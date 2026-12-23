/**
 * Standalone steps (standalone.ts): a step of kind `standalone` runs on an awb
 * hook of its own and in a session of its own, outside its workflow's
 * conversation. This file covers the execution side (the stored fields and their
 * migration, the hook, the dispatch, the prompt, everything that asks "which
 * hook or session is this step on", and the cleanup) and the HTTP API: the
 * settings it takes and refuses, and who may ask for more than the workflow has.
 * What becomes of the output is in standalone-delivery.test.ts.
 *
 * Hermetic like the other engine suites: a throwaway HOME, TARGET_HOME and
 * AWB_HOME, a fake awb broker on a random port that records every POST and never
 * calls back (the tests play the agent through `onStepResult`), and the hub's
 * real HTTP server on another one. HOME moves too because the harnesses'
 * transcripts are looked up under it.
 *
 * The database is seeded with the schema from before the feature, before db.ts
 * is imported, so every test here runs on a MIGRATED database.
 */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { StandaloneFields, Step, Workflow } from "./db.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-standalone-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
process.env.COPILOT_HOME = path.join(tmpHome, ".copilot");
// Copilot in docker needs a token the hub can resolve, and must never ask `gh` for a real one.
process.env.COPILOT_GITHUB_TOKEN = "github_pat_test_token";
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

// --- a database from before standalone steps existed ---------------------------
{
	const legacy = new DatabaseSync(path.join(targetHome, "target.db"));
	legacy.exec(`
		CREATE TABLE workflows (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_name TEXT NOT NULL UNIQUE, hook_url TEXT NOT NULL,
			secret TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', last_session_id TEXT, md_path TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE steps (
			id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'task', order_index INTEGER NOT NULL,
			description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT, session_id TEXT,
			callback_token TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
		);
	`);
	const now = new Date().toISOString();
	legacy
		.prepare("INSERT INTO workflows (id, name, agent_name, hook_url, secret, md_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.run("legacy-wf", "legacy", "legacy-agent", "http://127.0.0.1:9/hook/legacy-agent", "s", path.join(tmpHome, "legacy.md"), now, now);
	const insert = legacy.prepare(
		"INSERT INTO steps (id, workflow_id, kind, order_index, description, status, result, session_id, callback_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	insert.run("legacy-task", "legacy-wf", "task", 0, "an agent step", "done", "its result", "legacy-session", "tok1", now);
	insert.run("legacy-command", "legacy-wf", "command", 1, "a command step", "pending", null, null, "tok2", now);
	legacy.close();
}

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
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
// hooks.json names the fake broker's port, so the hooks the hub writes point at it and read back as local.
const hooksFile = path.join(awbHome, "hooks.json");
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { getStep, getWorkflow, latestStepSession, listSteps, listUndeliveredReports, open, setPendingReport } = db;
const { _impl: awbImpl, defaultSandboxImage, hookRuntime, refreshAvailableRunners, refreshDockerAvailable, sandboxTokenEnv } = await import("./awb.ts");
const { exitingWith } = await import("./awb-probe-fakes.ts");
const { saveAttachment } = await import("./attachments.ts");
const { loadConfig } = await import("./config.ts");
const { enabledModels } = await import("./model-catalog.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { probeStepProgress } = await import("./progress.ts");
const { recoveryView } = await import("./recovery.ts");
const { composeStepInput, INLINE_SUFFIX, memoryPointerLine, SUBAGENT_SUFFIX } = await import("./runner.ts");
const { createServer } = await import("./server.ts");
const { standaloneRuntime, stepSession, stepTarget } = await import("./standalone.ts");
const { standaloneResultsNote, stepResultsDir, stepResultsNote } = await import("./step-results.ts");
const { insertTcp, setWorkflowTcpSelections } = await import("./tcp-store.ts");
const { _impl: terminalImpl } = await import("./terminal.ts");
const { claudeProjectDir } = await import("./transcript.ts");
const {
	abortStep,
	addStep,
	cloneScheduledInstance,
	cloneWorkflow,
	createWorkflow,
	editStep,
	expireStale,
	forceStepStatus,
	onStepResult,
	removeStep,
	removeWorkflow,
	reopenStep,
	restartWorkflow,
	runStep,
	setSchedule,
	startWorkflow,
	updateWorkflowModel,
} = await import("./workflow.ts");

const cfg = loadConfig();
// Only a URL the prompt is checked for: nothing is ever sent to it.
cfg.sandboxHost = "hub.seen.from.docker";
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;

// Queued where the tests read them; nothing is delivered (the daemon's flush is not running).
db.saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "full" });

test.after(() => {
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

const CONTEXT = "BACKGROUND-OF-THE-WORKFLOW";
const PASS = JSON.stringify({ ok: true, reason: "met" });
const REJECT = JSON.stringify({ ok: false, reason: "the file is missing" });

type Hook = Record<string, unknown> & { sandbox?: { kind?: string; image?: string; mounts?: string[]; env?: string[] } };

function hooks(): Record<string, Hook> {
	return (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Hook> }).hooks;
}

/** The name the workflow context gives a standalone step's hook, spelled out rather than imported. */
function ownHook(workflow: Workflow, step: Step): string {
	return `${workflow.agentName}-standalone-${step.id.slice(0, 8)}`;
}

function posts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}`);
}

function lastPost(hookName: string): BrokerRequest {
	const post = posts(hookName).at(-1);
	if (!post) throw new Error(`nothing was dispatched to '${hookName}'`);
	return post;
}

function events(workflowId: string, kind: string): { sessionId: string | null; data: Record<string, unknown> }[] {
	const rows = open()
		.prepare("SELECT kind, session_id, payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { session_id: string | null; payload: string }[];
	return rows.map((r) => ({ sessionId: r.session_id, data: JSON.parse(r.payload) as Record<string, unknown> }));
}

async function until(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Plays the agent: the run the step is on ends with this outcome. */
async function finish(step: Step, result: string, sessionId?: string): Promise<void> {
	await onStepResult(step.id, { ok: true, result, ...(sessionId ? { sessionId } : {}) }, cfg, log);
}

async function fail(step: Step, error: string, sessionId?: string): Promise<void> {
	await onStepResult(step.id, { ok: false, error, ...(sessionId ? { sessionId } : {}) }, cfg, log);
}

/** Puts a running step past the hard timeout and sweeps. */
function timeOut(step: Step): void {
	db.promoteQueuedToRunning(step.id);
	const past = "2000-01-01T00:00:00.000Z";
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run(past, past, step.id);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
}

type WorkflowOptions = Parameters<typeof createWorkflow>[1];
type StepOptions = NonNullable<Parameters<typeof addStep>[2]>;

let seq = 0;

/** A workflow of three steps — agent, standalone, agent — on a claude/haiku/acceptEdits hook. */
function threeSteps(standalone: StepOptions = {}, options: WorkflowOptions = {}) {
	seq++;
	const workdir = fs.mkdtempSync(path.join(tmpHome, "wd-"));
	const workflow = createWorkflow(`QA standalone ${seq}`, {
		workdir,
		runner: "claude",
		model: "haiku",
		permissionMode: "acceptEdits",
		...options,
	});
	const before = addStep(workflow.id, "The agent step before it");
	const own = addStep(workflow.id, "The standalone step", { ...standalone, kind: "standalone" });
	const after = addStep(workflow.id, "The agent step after it");
	return { workflow, workdir, before, own, after, hook: ownHook(workflow, own) };
}

/** The same, with the first agent step done on `main-session` and the standalone step dispatched. */
async function dispatched(standalone: StepOptions = {}, options: WorkflowOptions = {}) {
	const run = threeSteps(standalone, options);
	await startWorkflow(run.workflow.id, cfg, log, [run.before.id, run.own.id, run.after.id]);
	const context = db.getContextStep(run.workflow.id);
	if (context) await finish(context, "understood", "main-session");
	await finish(run.before, "done", "main-session");
	assert.equal(getStep(run.own.id)?.status, "queued", "the standalone step was dispatched");
	return run;
}

function mainSession(workflow: Workflow): string | null {
	return getWorkflow(workflow.id)!.lastSessionId;
}

function writeTranscript(workdir: string, sessionId: string, text: string): void {
	const dir = claudeProjectDir(workdir);
	fs.mkdirSync(dir, { recursive: true });
	const usage = { input_tokens: 10, output_tokens: 5 };
	const lines = [
		{ type: "user", message: { role: "user", content: "go" } },
		{ type: "assistant", message: { id: `msg-${sessionId}`, role: "assistant", model: "claude-haiku-4-5", usage, content: [{ type: "text", text }] } },
	];
	fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

// --- 1. the data --------------------------------------------------------------------

test("the migration adds the four fields and leaves existing rows as they were", () => {
	const columns = (open().prepare("PRAGMA table_info(steps)").all() as { name: string }[]).map((c) => c.name);
	for (const name of ["standalone_runner", "standalone_model", "standalone_permission_mode", "standalone_sandbox"]) {
		assert.ok(columns.includes(name), `column ${name}`);
	}
	const task = getStep("legacy-task")!;
	assert.equal(task.kind, "task");
	assert.equal(task.status, "done");
	assert.equal(task.result, "its result");
	assert.equal(task.sessionId, "legacy-session");
	assert.equal(getStep("legacy-command")?.kind, "command");
	for (const step of [task, getStep("legacy-command")!]) {
		assert.deepEqual(
			[step.standaloneRunner, step.standaloneModel, step.standalonePermissionMode, step.standaloneSandbox],
			[null, null, null, null],
		);
	}
});

test("a standalone step stores its four fields, never has a subagent, and inherits what it leaves out", () => {
	const { workflow } = threeSteps();
	const full = addStep(workflow.id, "own settings", {
		kind: "standalone",
		standaloneRunner: "cursor",
		standaloneModel: "gpt-5",
		standalonePermissionMode: "plan",
		standaloneSandbox: "docker",
	});
	const stored = getStep(full.id)!;
	assert.equal(stored.kind, "standalone");
	assert.equal(stored.useSubagent, false);
	assert.equal(stored.standaloneRunner, "cursor");
	assert.equal(stored.standaloneModel, "gpt-5");
	assert.equal(stored.standalonePermissionMode, "plan");
	assert.equal(stored.standaloneSandbox, "docker");

	const bare = getStep(addStep(workflow.id, "inherits it all", { kind: "standalone" }).id)!;
	assert.deepEqual(
		[bare.standaloneRunner, bare.standaloneModel, bare.standalonePermissionMode, bare.standaloneSandbox],
		[null, null, null, null],
	);
});

test("settings of another kind are refused on a standalone step, and its fields on any other", () => {
	const { workflow, before, own } = threeSteps();
	const standalone = { kind: "standalone" } as const;
	assert.throws(() => addStep(workflow.id, "x", { ...standalone, useSubagent: true }), /without a subagent/);
	assert.throws(() => addStep(workflow.id, "x", { ...standalone, pipelineId: "p" }), /pipeline/);
	assert.throws(() => addStep(workflow.id, "x", { ...standalone, onSuccessTask: "t" }), /on-success/);
	assert.throws(() => addStep(workflow.id, "x", { standaloneModel: "opus" }), /standaloneModel/);
	assert.throws(() => editStep(workflow.id, before.id, "x", { standaloneSandbox: "docker" }), /standaloneSandbox/);
	assert.throws(() => editStep(workflow.id, own.id, "x", { useSubagent: true }), /without a subagent/);
	assert.throws(() => addStep(workflow.id, " ", standalone), /description is required/);
});

test("editing: an omitted field is kept, null means inherited, and the kind can change both ways while pending", () => {
	const { workflow, before, own } = threeSteps({ standaloneRunner: "cursor", standaloneModel: "gpt-5", acceptanceCriteria: "it works" });
	editStep(workflow.id, own.id, "new text", {});
	assert.equal(getStep(own.id)?.description, "new text");
	assert.equal(getStep(own.id)?.standaloneRunner, "cursor");
	editStep(workflow.id, own.id, "new text", { standaloneModel: null });
	assert.equal(getStep(own.id)?.standaloneRunner, "cursor");
	assert.equal(getStep(own.id)?.standaloneModel, null);

	editStep(workflow.id, own.id, "new text", { kind: "task" });
	const task = getStep(own.id)!;
	assert.equal(task.kind, "task");
	assert.equal(task.standaloneRunner, null, "leaving standalone clears the fields");
	assert.equal(task.useSubagent, true, "and gives the agent step its default");
	assert.equal(task.acceptanceCriteria, "it works", "an agent step has a judge too, so the criterion stays");

	editStep(workflow.id, before.id, "now standalone", { kind: "standalone", standaloneSandbox: "docker" });
	const standalone = getStep(before.id)!;
	assert.equal(standalone.kind, "standalone");
	assert.equal(standalone.standaloneSandbox, "docker");
	assert.equal(standalone.useSubagent, false);
	assert.equal(standalone.acceptanceCriteria, null);
});

test("changing the kind or a field clears the step's session; changing only its text does not", async () => {
	const { workflow, own } = await dispatched({ acceptanceCriteria: "it works" });
	await fail(own, "boom", "own-session");
	reopenStep(workflow.id, own.id, log);
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	editStep(workflow.id, own.id, "another text", { acceptanceCriteria: "it works well", standaloneModel: null });
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	editStep(workflow.id, own.id, "another text", { standaloneModel: "opus" });
	assert.equal(getStep(own.id)?.sessionId, null);

	db.setStepSession(own.id, "own-session");
	editStep(workflow.id, own.id, "another text", { kind: "task" });
	assert.equal(getStep(own.id)?.sessionId, null);
});

test("effective settings: each field is the step's own, or the workflow's", () => {
	const inherit: StandaloneFields = {
		standaloneRunner: null,
		standaloneModel: null,
		standalonePermissionMode: null,
		standaloneSandbox: null,
		standaloneEffort: null,
	};
	const { workflow } = threeSteps();
	assert.deepEqual(standaloneRuntime(inherit, workflow), {
		runner: "claude",
		model: "haiku",
		effort: null,
		permissionMode: "acceptEdits",
		sandbox: "host",
		image: null,
	});
	// The workflow's model is an id of the workflow's agent: another agent gets its CLI's default.
	assert.equal(standaloneRuntime({ ...inherit, standaloneRunner: "cursor" }, workflow)?.model, null);
	assert.equal(standaloneRuntime({ ...inherit, standaloneRunner: "claude" }, workflow)?.model, "haiku");
	assert.equal(standaloneRuntime({ ...inherit, standaloneRunner: "cursor", standaloneModel: "gpt-5" }, workflow)?.model, "gpt-5");
	assert.equal(standaloneRuntime({ ...inherit, standalonePermissionMode: "readOnly" }, workflow)?.permissionMode, "readOnly");
	// A workflow with no permission mode IS read-only.
	const readOnly = threeSteps({}, { permissionMode: undefined }).workflow;
	assert.equal(standaloneRuntime(inherit, readOnly)?.permissionMode, "readOnly");
	// The workflow's image ships the workflow's agent.
	const contained = threeSteps({}, { sandbox: "docker", image: "my-image:1" }).workflow;
	assert.equal(standaloneRuntime(inherit, contained)?.image, "my-image:1");
	assert.equal(standaloneRuntime({ ...inherit, standaloneRunner: "copilot" }, contained)?.image, "target-agent-copilot:latest");
	assert.equal(standaloneRuntime({ ...inherit, standaloneSandbox: "host" }, contained)?.image, null);
	// Nothing to inherit from when the workflow's hook is elsewhere.
	assert.equal(standaloneRuntime(inherit, { hookUrl: "http://example.com/hook/x" }), null);
});

// --- 2. the hook ----------------------------------------------------------------------

const RUNNERS = [
	{ runner: "claude", model: "opus" },
	{ runner: "cursor", model: "gpt-5" },
	{ runner: "copilot", model: "gpt-5-mini" },
	{ runner: "free-code", model: "kimi-k3" },
] as const;

for (const { runner, model } of RUNNERS) {
	test(`${runner} on the host: the step's hook has its consumer, model and permission mode, and the rest of its workflow's`, async () => {
		const { workflow, hook } = await dispatched({
			standaloneRunner: runner,
			standaloneModel: model,
			standalonePermissionMode: "plan",
		});
		const own = hooks()[hook];
		const main = hooks()[workflow.agentName];
		assert.deepEqual(own, { ...main, consumers: [`spawn:${runner}`], model, permissionMode: "plan" });
		assert.equal(own.sandbox, undefined);
		assert.deepEqual(main.consumers, ["spawn:claude"], "the workflow's own hook is untouched");
		assert.equal(main.model, "haiku");
		assert.equal(posts(hook).length, 1);
		assert.equal(lastPost(hook).headers["x-webhook-secret"], workflow.secret);
	});

	test(`${runner} in docker, for a workflow on the host: its default image, its token variables and the workflow's mounts`, async () => {
		const mount = fs.mkdtempSync(path.join(tmpHome, "mount-"));
		const { workflow, hook } = await dispatched(
			{ standaloneRunner: runner, standaloneSandbox: "docker" },
			{ dockerMounts: [mount] },
		);
		const own = hooks()[hook];
		assert.deepEqual(own.consumers, [`spawn:${runner}`]);
		assert.equal(own.model, runner === "claude" ? "haiku" : undefined, "the workflow's model only fits its own agent");
		assert.equal(own.permissionMode, "acceptEdits", "inherited");
		assert.equal(own.sandbox?.kind, "docker");
		assert.equal(own.sandbox?.image, defaultSandboxImage(runner));
		assert.ok(own.sandbox?.mounts?.includes(mount), "the workflow's mounts");
		assert.ok(own.sandbox?.mounts?.includes(stepResultsDir(workflow.agentName)), "and its step results");
		assert.deepEqual(own.sandbox?.env?.map((entry) => entry.split("=")[0]), sandboxTokenEnv(runner));
		assert.equal(hooks()[workflow.agentName].sandbox, undefined, "the workflow still runs on the host");
	});
}

test("a docker workflow: its image for the same agent, the other agent's own image, and no container at all for `host`", async () => {
	const docker = { sandbox: "docker", image: "my-image:1" } as const;
	const same = await dispatched({}, docker);
	assert.equal(hooks()[same.hook].sandbox?.image, "my-image:1");
	const other = await dispatched({ standaloneRunner: "copilot" }, docker);
	assert.equal(hooks()[other.hook].sandbox?.image, "target-agent-copilot:latest");
	assert.deepEqual(hooks()[other.hook].sandbox?.env?.map((entry) => entry.split("=")[0]), sandboxTokenEnv("copilot"));
	const host = await dispatched({ standaloneSandbox: "host", acceptBypassRisk: true }, docker);
	assert.equal(hooks()[host.hook].sandbox, undefined);
	assert.equal(hooks()[host.workflow.agentName].sandbox?.image, "my-image:1");
});

test("in docker the step results are mounted, and exist, even before any step has left one", async () => {
	const { workflow, own, hook } = threeSteps({ standaloneSandbox: "docker" });
	assert.equal(fs.existsSync(stepResultsDir(workflow.agentName)), false);
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	assert.ok(fs.existsSync(stepResultsDir(workflow.agentName)));
	assert.ok(hooks()[hook].sandbox?.mounts?.includes(stepResultsDir(workflow.agentName)));
});

test("readOnly is a hook with no permission mode", async () => {
	const { workflow, hook } = await dispatched({ standalonePermissionMode: "readOnly" });
	assert.equal("permissionMode" in hooks()[hook], false);
	assert.equal(hooks()[workflow.agentName].permissionMode, "acceptEdits");
});

test("the hook is refreshed at every dispatch", async () => {
	const { workflow, own, hook } = await dispatched();
	assert.equal(hooks()[hook].model, "haiku");
	await fail(own, "boom", "own-session");
	updateWorkflowModel(workflow.id, "sonnet");
	editStep(workflow.id, own.id, own.description, { standalonePermissionMode: "plan" });
	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(hooks()[hook].model, "sonnet", "the workflow's new model is inherited");
	assert.equal(hooks()[hook].permissionMode, "plan", "and so is the step's own edit");
});

test("the step fails, and says why, when its workflow's hook is not there to copy", async () => {
	const { workflow, before, own, hook } = threeSteps();
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id]);
	const all = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Hook> };
	delete all.hooks[workflow.agentName];
	fs.writeFileSync(hooksFile, JSON.stringify(all));
	await finish(before, "done", "main-session");
	assert.equal(getStep(own.id)?.status, "failed");
	assert.match(String(getStep(own.id)?.error), /own hook/);
	assert.equal(posts(hook).length, 0);
});

// --- 3. the session ----------------------------------------------------------------------

test("the first attempt starts a new session, and the steps around it stay on the workflow's", async () => {
	const { workflow, own, after, hook } = await dispatched();
	assert.equal(posts(hook).length, 1);
	assert.equal(lastPost(hook).headers.sessionid, undefined, "no session id on the first attempt");
	assert.equal(lastPost(hook).body.jobId, own.id);
	assert.equal(mainSession(workflow), "main-session");

	await finish(own, "the output", "own-session");
	assert.equal(getStep(own.id)?.status, "done");
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	assert.equal(mainSession(workflow), "main-session");
	assert.equal(getStep(after.id)?.status, "queued", "the workflow went on");
	assert.equal(lastPost(workflow.agentName).body.jobId, after.id);
	assert.equal(lastPost(workflow.agentName).headers.sessionid, "main-session");

	await finish(after, "done", "main-session");
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
	assert.equal(mainSession(workflow), "main-session");
});

test("the judge and its retry resume the step's own session", async () => {
	const { workflow, own, after, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 });
	await finish(own, "attempt one", "own-session");
	assert.equal(posts(hook).length, 2, "the judge runs on the step's hook");
	assert.equal(lastPost(hook).headers.sessionid, "own-session");
	assert.match(String(lastPost(hook).body.input), /out\.txt exists/);
	assert.doesNotMatch(String(lastPost(hook).body.input), /another session/, "it resumes the work, so it is not told about it");

	await finish(own, REJECT, "own-session");
	assert.equal(posts(hook).length, 3);
	assert.equal(lastPost(hook).headers.sessionid, "own-session", "the retry resumes it too");
	assert.match(String(lastPost(hook).body.input), /the file is missing/);
	assert.equal(mainSession(workflow), "main-session");

	await finish(own, "attempt two", "own-session");
	assert.equal(lastPost(hook).headers.sessionid, "own-session");
	await finish(own, PASS, "own-session");
	assert.equal(getStep(own.id)?.status, "done");
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	assert.equal(mainSession(workflow), "main-session");
	assert.equal(lastPost(workflow.agentName).body.jobId, after.id);
	assert.equal(lastPost(workflow.agentName).headers.sessionid, "main-session");
});

test("a final judge rejection leaves the workflow's session alone", async () => {
	const { workflow, own } = await dispatched({ acceptanceCriteria: "out.txt exists" });
	await finish(own, "attempt", "own-session");
	await finish(own, REJECT, "own-session");
	assert.equal(getStep(own.id)?.status, "failed");
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	assert.equal(mainSession(workflow), "main-session");
	assert.equal(latestStepSession(workflow.id), "main-session");
});

test("a failed run leaves the workflow's session alone", async () => {
	const { workflow, own } = await dispatched();
	await fail(own, "boom", "own-session");
	assert.equal(getStep(own.id)?.status, "failed");
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	assert.equal(mainSession(workflow), "main-session");
});

test("a session id the judge reports anew is followed by the retry, not by the workflow", async () => {
	const { workflow, own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 });
	await finish(own, "attempt one", "own-session");
	await finish(own, REJECT, "own-session-forked");
	assert.equal(lastPost(hook).headers.sessionid, "own-session-forked");
	assert.equal(mainSession(workflow), "main-session");
});

test("a run that reports no session: its judge starts fresh, with the task and the result in the prompt", async () => {
	const { workflow, own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 });
	await finish(own, `RESULT-START ${"é".repeat(20 * 1024)} RESULT-END`);
	const judge = lastPost(hook);
	assert.equal(judge.headers.sessionid, undefined);
	const prompt = String(judge.body.input);
	assert.match(prompt, /The standalone step/, "the task");
	assert.match(prompt, /RESULT-START/, "and what came of it");
	assert.doesNotMatch(prompt, /RESULT-END/, "up to a size that fits a prompt");
	assert.ok(prompt.includes(stepResultsDir(workflow.agentName)), "with the file that has all of it");
	assert.doesNotMatch(prompt, /�/, "cut between characters");
	assert.match(prompt, /out\.txt exists/);

	// That judge's conversation is not the step's: the retry starts over, with everything it needs.
	await finish(own, REJECT, "judge-session");
	assert.equal(lastPost(hook).headers.sessionid, undefined);
	assert.equal(getStep(own.id)?.sessionId, null);
	assert.match(String(lastPost(hook).body.input), /the file is missing/);
	assert.equal(mainSession(workflow), "main-session");
});

test("a timed-out attempt is killed on the step's hook and its retry resumes the step's session", async () => {
	const { workflow, own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 2 });
	await finish(own, "attempt one", "own-session");
	await finish(own, REJECT, "own-session");
	assert.equal(posts(hook).length, 3);

	timeOut(own);
	await until(() => posts(hook).length === 4, "the timeout retry");
	const kills = brokerRequests.filter((r) => r.path.endsWith("/abort") && r.body.jobId === own.id);
	assert.deepEqual(kills.map((r) => r.path), [`/hook/${hook}/abort`]);
	assert.equal(lastPost(hook).headers.sessionid, "own-session");
	assert.match(String(lastPost(hook).body.input), /timed out before finishing/);
	assert.equal(mainSession(workflow), "main-session");
	assert.equal(latestStepSession(workflow.id), "main-session");
});

test("a first attempt that times out left no session: the retry starts over with the whole prompt", async () => {
	const { workflow, own, hook } = await dispatched({ maxRetries: 1 }, { conversationContext: CONTEXT });
	timeOut(own);
	await until(() => posts(hook).length === 2, "the timeout retry");
	assert.equal(lastPost(hook).headers.sessionid, undefined);
	const prompt = String(lastPost(hook).body.input);
	assert.match(prompt, new RegExp(CONTEXT));
	assert.match(prompt, /timed out before finishing/);
	assert.equal(mainSession(workflow), "main-session");
});

test("a one-off run starts a new session every time, and never touches the workflow's", async () => {
	const { workflow, own, hook } = await dispatched();
	await fail(own, "boom", "first-session");
	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(lastPost(hook).headers.sessionid, undefined, "a new run, not a retry of the failed one");
	await finish(own, "the output", "second-session");
	assert.equal(getStep(own.id)?.status, "done");
	assert.equal(getStep(own.id)?.sessionId, "second-session");
	assert.equal(mainSession(workflow), "main-session");

	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(lastPost(hook).headers.sessionid, undefined);
	assert.equal(mainSession(workflow), "main-session");
});

test("a one-off run of a step that failed with its retries used is a first attempt, not one more retry", async () => {
	const { workflow, own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 }, { conversationContext: CONTEXT });
	for (const _attempt of [1, 2]) {
		await finish(own, "attempt", "own-session");
		await finish(own, REJECT, "own-session");
	}
	assert.equal(getStep(own.id)?.status, "failed");
	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(lastPost(hook).headers.sessionid, undefined);
	assert.match(String(lastPost(hook).body.input), new RegExp(CONTEXT));
	assert.equal(mainSession(workflow), "main-session");
});

test("a one-off run is judged and retried in its own session as well", async () => {
	const { workflow, own, hook } = threeSteps({ acceptanceCriteria: "out.txt exists", maxRetries: 1 });
	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(lastPost(hook).headers.sessionid, undefined);
	await finish(own, "attempt one", "own-session");
	assert.equal(lastPost(hook).headers.sessionid, "own-session", "the judge");
	await finish(own, REJECT, "own-session");
	assert.equal(lastPost(hook).headers.sessionid, "own-session", "the retry");
	await finish(own, "attempt two", "own-session");
	await finish(own, PASS, "own-session");
	assert.equal(getStep(own.id)?.status, "done");
	// A one-off run of an agent step starts the workflow's conversation. This one did not.
	assert.equal(mainSession(workflow), null);
	assert.equal(getWorkflow(workflow.id)?.contextInjected, false);
});

test("a step run again after Reopen, Restart or a status set by hand starts a new session", async () => {
	const rejected = { acceptanceCriteria: "out.txt exists", maxRetries: 1 };
	const runOut = async (run: Awaited<ReturnType<typeof dispatched>>) => {
		for (const _attempt of [1, 2]) {
			await finish(run.own, "attempt", "own-session");
			await finish(run.own, REJECT, "own-session");
		}
		assert.equal(getStep(run.own.id)?.status, "failed");
		assert.equal(getStep(run.own.id)?.retryCount, 1);
	};

	const reopened = await dispatched(rejected);
	await runOut(reopened);
	reopenStep(reopened.workflow.id, reopened.own.id, log);
	await startWorkflow(reopened.workflow.id, cfg, log, [reopened.own.id]);
	assert.equal(lastPost(reopened.hook).headers.sessionid, undefined, "reopened");

	const restarted = await dispatched(rejected);
	await runOut(restarted);
	await restartWorkflow(restarted.workflow.id, cfg, log, [restarted.own.id]);
	assert.equal(lastPost(restarted.hook).headers.sessionid, undefined, "restarted");

	const forced = await dispatched(rejected);
	await runOut(forced);
	forceStepStatus(forced.workflow.id, forced.own.id, "pending", log);
	assert.equal(getStep(forced.own.id)?.sessionId, null);
	await startWorkflow(forced.workflow.id, cfg, log, [forced.own.id]);
	assert.equal(lastPost(forced.hook).headers.sessionid, undefined, "set back to pending");
});

test("a held step keeps its session through its manual review", async () => {
	const { workflow, own } = await dispatched({ manualReview: true });
	await finish(own, "the output", "own-session");
	assert.equal(getStep(own.id)?.status, "waiting");
	assert.equal(getStep(own.id)?.sessionId, "own-session");
	assert.equal(mainSession(workflow), "main-session");
});

// --- 4. the prompt -------------------------------------------------------------------------

test("the prompt is self-sufficient although the main conversation already has the context", async () => {
	const { workflow, before, own, hook } = threeSteps({ acceptanceCriteria: "out.txt exists" }, { conversationContext: CONTEXT });
	const image = { mime: "image/png", data: Buffer.from("png") };
	saveAttachment({ ...image, workflowId: workflow.id, stepId: null, field: "context", filename: "spec.png" });
	saveAttachment({ ...image, workflowId: workflow.id, stepId: own.id, field: "description", filename: "mock.png" });
	db.updateWorkflowSchedule(workflow.id, { previousRunBlock: "PREVIOUS-RUN-BLOCK" });
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id]);
	await finish(db.getContextStep(workflow.id)!, "understood", "main-session");
	await finish(before, "done", "main-session");
	assert.equal(getWorkflow(workflow.id)?.contextInjected, true, "the main conversation has it");
	const prompt = String(lastPost(hook).body.input);
	assert.match(prompt, new RegExp(CONTEXT));
	assert.match(prompt, /spec\.png/, "the context's images");
	assert.match(prompt, /PREVIOUS-RUN-BLOCK/);
	assert.match(prompt, /The standalone step/);
	assert.match(prompt, /mock\.png/, "the step's images");
	assert.match(prompt, /out\.txt exists/, "what it will be judged on");
	assert.ok(prompt.includes(standaloneResultsNote(workflow.agentName)), "where the steps before it left their results");
	assert.ok(!prompt.includes(SUBAGENT_SUFFIX) && !prompt.includes(INLINE_SUFFIX), "and nothing about a subagent or a shared thread");
	assert.equal(getWorkflow(workflow.id)?.contextInjected, true);

	await finish(own, "attempt", "own-session");
	assert.doesNotMatch(String(lastPost(hook).body.input), new RegExp(CONTEXT), "the judge resumes a session that has it");
});

test("a retry carries the usual retry notes and not the context again", async () => {
	const { own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 }, { conversationContext: CONTEXT });
	assert.match(String(lastPost(hook).body.input), new RegExp(CONTEXT));
	await finish(own, "attempt one", "own-session");
	await finish(own, REJECT, "own-session");
	const retry = String(lastPost(hook).body.input);
	assert.doesNotMatch(retry, new RegExp(CONTEXT));
	assert.match(retry, /did not pass the acceptance evaluation/);
	assert.match(retry, /The standalone step/);
});

test("the main conversation still gets its context when a standalone step ran first", async () => {
	const { workflow, before, own, hook } = threeSteps({}, {});
	// No context step (an older workflow): the context goes in front of the first agent step instead.
	open().prepare("UPDATE workflows SET conversation_context = ? WHERE id = ?").run(CONTEXT, workflow.id);
	await runStep(workflow.id, own.id, cfg, log);
	assert.match(String(lastPost(hook).body.input), new RegExp(CONTEXT));
	await finish(own, "the output", "own-session");
	assert.equal(getWorkflow(workflow.id)?.contextInjected, false);
	await startWorkflow(workflow.id, cfg, log, [before.id]);
	assert.equal(lastPost(workflow.agentName).headers.sessionid, undefined);
	assert.match(String(lastPost(workflow.agentName).body.input), new RegExp(CONTEXT));
});

test("the prompt neither carries nor marks as delivered a report owed to the main conversation", async () => {
	const { workflow, before, own, after, hook } = threeSteps();
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id, after.id]);
	setPendingReport(before.id, "REPORT-OF-A-PIPELINE");
	await finish(before, "done", "main-session");
	assert.doesNotMatch(String(lastPost(hook).body.input), /REPORT-OF-A-PIPELINE/);
	assert.deepEqual(listUndeliveredReports(workflow.id).map((r) => r.stepId), [before.id]);
	await finish(own, "the output", "own-session");
	assert.equal(lastPost(workflow.agentName).body.jobId, after.id);
	assert.match(String(lastPost(workflow.agentName).body.input), /REPORT-OF-A-PIPELINE/);
	assert.deepEqual(listUndeliveredReports(workflow.id), []);
});

test("attached tools come with the hub's address as the step's own sandbox sees it", async () => {
	const tcp = insertTcp({
		name: "QA tools",
		tools: [{ name: "ping", description: "Pings", requestTemplate: "curl http://127.0.0.1:9", inputs: [], tokens: {} }],
	});
	const start = async (standalone: StepOptions, options: WorkflowOptions) => {
		const run = threeSteps(standalone, options);
		setWorkflowTcpSelections(run.workflow.id, [{ tcpId: tcp.id, toolNames: null }]);
		await startWorkflow(run.workflow.id, cfg, log, [run.own.id]);
		return String(lastPost(run.hook).body.input);
	};
	const onHost = new RegExp(`http://${cfg.host.replaceAll(".", "\\.")}:${cfg.port}/api/tcps/execute`);
	const fromDocker = new RegExp(`http://hub\\.seen\\.from\\.docker:${cfg.port}/api/tcps/execute`);
	assert.match(await start({}, {}), onHost);
	assert.match(await start({ standaloneSandbox: "docker" }, {}), fromDocker);
	assert.match(await start({ standaloneSandbox: "host", acceptBypassRisk: true }, { sandbox: "docker" }), onHost);
});

// --- 5. abort -------------------------------------------------------------------------------

test("abort kills the run on the step's hook", async () => {
	const { workflow, own, hook } = await dispatched();
	const { abort } = await abortStep(workflow.id, own.id, log);
	assert.deepEqual(abort, { result: "killed", confirmed: true });
	const kills = brokerRequests.filter((r) => r.path.endsWith("/abort") && r.body.jobId === own.id);
	assert.deepEqual(kills.map((r) => r.path), [`/hook/${hook}/abort`]);
	assert.equal(kills[0].headers["x-webhook-secret"], workflow.secret);
	assert.equal(getStep(own.id)?.status, "failed");
	assert.equal(getStep(own.id)?.error, "aborted");
	assert.equal(mainSession(workflow), "main-session");
});

// --- 6. the watchdog ------------------------------------------------------------------------

function touch(file: string, ageMs: number): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "{}\n");
	const at = new Date(Date.now() - ageMs);
	fs.utimesSync(file, at, at);
	return file;
}

test("the watchdog reads the artifacts of the step's own agent and hook", async () => {
	const { workflow, workdir, before, own, hook } = await dispatched({ standaloneRunner: "free-code" });
	db.promoteQueuedToRunning(own.id);
	// The workflow's own agent is busy with something newer. None of it is this step's.
	touch(path.join(claudeProjectDir(workdir), "main-session.jsonl"), 0);
	touch(path.join(awbHome, "sessions", workflow.agentName, "main.jsonl"), 0);
	touch(path.join(awbHome, "logs", `${workflow.agentName}-1700000000000.log`), 0);
	const probe = (step: Step) => probeStepProgress(getWorkflow(workflow.id)!, getStep(step.id)!, cfg, true);
	assert.equal(probe(own), null, "nothing of its own yet");

	const runLog = touch(path.join(awbHome, "logs", `${hook}-1700000000001.log`), 60_000);
	assert.equal(probe(own)?.source, runLog);
	const session = touch(path.join(awbHome, "sessions", hook, "own.jsonl"), 60_000);
	assert.equal(probe(own)?.source, session);
	assert.equal(probe(own)?.kind, "session-file");

	// And the other way round: an agent step of the workflow is not kept alive by the standalone step's files.
	assert.equal(probe(before)?.source, path.join(claudeProjectDir(workdir), "main-session.jsonl"));
});

test("a standalone step's run log is not its workflow's", async () => {
	// Cursor keeps its session files by id, so an agent step with none yet is watched through its run log.
	const { workflow, before, hook } = await dispatched({}, { runner: "cursor", model: undefined });
	touch(path.join(awbHome, "logs", `${hook}-1700000000002.log`), 0);
	const main = touch(path.join(awbHome, "logs", `${workflow.agentName}-1700000000003.log`), 60_000);
	assert.equal(probeStepProgress(getWorkflow(workflow.id)!, getStep(before.id)!, cfg, true)?.source, main);
});

test("the watchdog of a step whose session is unknown does not look at the workflow's", async () => {
	const { workflow, own } = await dispatched({ standaloneRunner: "copilot" });
	// main-session is the workflow's, and a Copilot session of that name exists.
	const main = touch(path.join(tmpHome, ".copilot", "session-state", "main-session", "events.jsonl"), 0);
	const probe = () => probeStepProgress(getWorkflow(workflow.id)!, getStep(own.id)!, cfg, true);
	assert.equal(probe(), null, `never ${main}`);
	const ownFile = touch(path.join(tmpHome, ".copilot", "session-state", "own-copilot", "events.jsonl"), 0);
	db.setStepSession(own.id, "own-copilot");
	assert.equal(probe()?.source, ownFile);
});

// --- 7. which conversation is it ---------------------------------------------------------------

test("stepTarget: the workflow's hook for an agent or a command step, its own for a standalone one", async () => {
	const { workflow, before, own, hook } = threeSteps({ standaloneRunner: "free-code", standaloneSandbox: "docker" });
	const main = stepTarget(before, workflow);
	assert.equal(main.hookUrl, workflow.hookUrl);
	assert.equal(main.hookName, workflow.agentName);
	assert.deepEqual(main.runtime, hookRuntime(workflow.hookUrl));
	assert.equal(stepSession(before, { ...workflow, lastSessionId: "main-session" }), "main-session");

	// Before its first dispatch there is no hook to read: the answer is what that dispatch will use.
	assert.equal(hooks()[hook], undefined);
	const planned = stepTarget(own, workflow);
	assert.equal(planned.hookUrl, workflow.hookUrl.replace(workflow.agentName, hook));
	assert.equal(planned.secret, workflow.secret);
	assert.equal(planned.hookName, hook);
	assert.equal(planned.runtime.harness, "free-code");
	assert.equal(planned.runtime.sandbox?.image, "target-agent-freecode:latest");
	assert.equal(planned.runtime.workdir, main.runtime.workdir);
	assert.equal(planned.runtime.model, null);
	assert.equal(stepSession(own, { ...workflow, lastSessionId: "main-session" }), null, "never the workflow's");

	await startWorkflow(workflow.id, cfg, log, [own.id]);
	const actual = stepTarget(getStep(own.id)!, workflow);
	assert.equal(actual.runtime.harness, "free-code");
	assert.equal(actual.hookUrl, planned.hookUrl);
	assert.equal(actual.runtime.sandbox?.image, planned.runtime.sandbox?.image);
});

test("the workflow's conversation is never the standalone step's: latest session, session-info, token meter", async () => {
	const { workflow, workdir, own } = await dispatched({ standaloneRunner: "free-code" });
	writeTranscript(workdir, "main-session", "MAIN-WORDS");
	await fail(own, "boom", "/tmp/own-session.jsonl");
	// The newest step with a session is the standalone one.
	open().prepare("UPDATE steps SET started_at = ? WHERE id = ?").run("2999-01-01T00:00:00.000Z", own.id);
	assert.equal(latestStepSession(workflow.id), "main-session");

	const info = (await (await fetch(`${hub}/api/workflows/${workflow.id}/session-info`, { headers: { authorization: `Bearer ${cfg.adminToken}` } })).json()) as Record<string, unknown>;
	assert.equal(info.sessionId, "main-session");
	assert.equal(info.harness, "claude");

	const printed = execFileSync(process.execPath, ["tokens.ts", workflow.id], { cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	assert.match(printed, /main-session/);
	assert.doesNotMatch(printed, /own-session/);
});

test("the step's own conversation: preview, resume command and terminal are of its session and its agent", async (t) => {
	const { workflow, workdir, before, own } = await dispatched({ standaloneModel: "opus", standaloneSandbox: "docker" });
	writeTranscript(workdir, "main-session", "MAIN-WORDS");
	writeTranscript(workdir, "own-session", "OWN-WORDS");
	const admin = { authorization: `Bearer ${cfg.adminToken}` };
	const conversation = async (step: Step) => {
		const res = await fetch(`${hub}/api/workflows/${workflow.id}/steps/${step.id}/conversation`, { headers: admin });
		assert.equal(res.status, 200);
		return (await res.json()) as Record<string, unknown> & { preview: { text: string } | null };
	};
	const none = await conversation(own);
	assert.equal(none.sessionId, null, "no session reported yet, and the workflow's is not offered instead");
	assert.equal(none.preview, null);
	assert.equal(none.resumeCommand, null);

	await fail(own, "boom", "own-session");
	const mine = await conversation(own);
	assert.equal(mine.sessionId, "own-session");
	assert.equal(mine.harness, "claude");
	assert.equal(mine.model, "opus");
	assert.equal(mine.sandbox, "docker");
	assert.match(String(mine.preview?.text), /OWN-WORDS/);
	assert.doesNotMatch(String(mine.preview?.text), /MAIN-WORDS/);
	assert.match(String(mine.resumeCommand), /docker run .*target-agent:latest.*own-session/);

	const main = await conversation(before);
	assert.equal(main.sessionId, "main-session");
	assert.equal(main.sandbox, "host");
	assert.match(String(main.preview?.text), /MAIN-WORDS/);

	assert.equal((await fetch(`${hub}/api/workflows/${workflow.id}/steps/${own.id}/conversation`)).status, 401);
	assert.equal((await fetch(`${hub}/api/workflows/${workflow.id}/steps/nope/conversation`, { headers: admin })).status, 404);

	// The terminal is faked: no window opens here.
	const commands: string[] = [];
	const originalSpawn = terminalImpl.spawn;
	t.after(() => {
		terminalImpl.spawn = originalSpawn;
	});
	terminalImpl.spawn = ((_bin: string, args: string[]) => {
		commands.push(args.at(-1) ?? "");
		return {
			once(event: string, cb: () => void) {
				if (event === "spawn") cb();
			},
			unref() {},
		};
	}) as unknown as typeof terminalImpl.spawn;
	const opened = await fetch(`${hub}/api/workflows/${workflow.id}/steps/${own.id}/open-terminal`, { method: "POST", headers: admin });
	assert.equal(opened.status, 200);
	assert.match(commands.join("\n"), /docker run .*own-session/s);
	const openedMain = await fetch(`${hub}/api/workflows/${workflow.id}/open-terminal`, { method: "POST", headers: admin });
	assert.equal(((await openedMain.json()) as { sessionId: string }).sessionId, "main-session");
});

test("a recovery reads the conversation the failed standalone step ran in", async () => {
	const { workflow, workdir, own } = await dispatched({ acceptanceCriteria: "out.txt exists", recoverOnFailure: true });
	writeTranscript(workdir, "main-session", "MAIN-WORDS");
	writeTranscript(workdir, "own-session", "OWN-WORDS");
	await finish(own, "attempt", "own-session");
	await finish(own, REJECT, "own-session");
	const recovery = db.getRunningRecovery(workflow.id);
	if (!recovery) throw new Error("the final rejection started no recovery");
	const view = recoveryView(recovery) as { failedStep: { transcriptExcerpt: string | null } };
	assert.match(String(view.failedStep.transcriptExcerpt), /OWN-WORDS/);
	assert.doesNotMatch(String(view.failedStep.transcriptExcerpt), /MAIN-WORDS/);
	assert.equal(mainSession(workflow), "main-session");
});

// --- 8. the events -------------------------------------------------------------------------------

test("usage and conversation snapshots of a standalone step are its own and say so; an agent step's are unchanged", async () => {
	const { workflow, workdir, before, own, after } = threeSteps();
	writeTranscript(workdir, "main-session", "MAIN-WORDS");
	writeTranscript(workdir, "own-session", "OWN-WORDS");
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id, after.id]);
	await finish(before, "done", "main-session");
	await finish(own, "the output", "own-session");
	await finish(after, "done", "main-session");

	for (const kind of ["usage.snapshot", "conversation.snapshot"]) {
		const [first, mine, last] = events(workflow.id, kind);
		assert.ok(first && mine && last, `${kind} for each step`);
		assert.equal(mine.sessionId, "own-session");
		assert.equal(mine.data.step_id, own.id);
		assert.equal(mine.data.standalone, true);
		for (const agent of [first, last]) {
			assert.equal(agent.sessionId, "main-session");
			assert.equal("step_id" in agent.data, false);
			assert.equal("standalone" in agent.data, false);
		}
	}
	const texts = events(workflow.id, "conversation.snapshot").map((e) => String(e.data.text));
	assert.match(texts[1]!, /OWN-WORDS/);
	assert.doesNotMatch(texts[1]!, /MAIN-WORDS/);
	assert.match(texts[0]!, /MAIN-WORDS/);
});

test("the snapshots of a standalone step are read as its own agent's, not its workflow's", async () => {
	const { workflow, workdir, own } = await dispatched({ standaloneRunner: "copilot" });
	writeTranscript(workdir, "copilot-session", "NOT-A-CLAUDE-SESSION");
	const file = path.join(tmpHome, ".copilot", "session-state", "copilot-session", "events.jsonl");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify({ type: "assistant.message", data: { content: "COPILOT-WORDS" } })}\n`);
	await finish(own, "the output", "copilot-session");
	const usage = events(workflow.id, "usage.snapshot").find((e) => e.sessionId === "copilot-session")!;
	assert.equal(usage.data.agent, "copilot");
	const conversation = events(workflow.id, "conversation.snapshot").find((e) => e.sessionId === "copilot-session")!;
	assert.match(String(conversation.data.text), /COPILOT-WORDS/);
	assert.doesNotMatch(String(conversation.data.text), /NOT-A-CLAUDE-SESSION/);
});

test("a standalone step with no session of its own reports no snapshot, rather than the workflow's", async () => {
	const { workflow, workdir, own } = await dispatched();
	writeTranscript(workdir, "main-session", "MAIN-WORDS");
	const count = events(workflow.id, "usage.snapshot").length;
	await fail(own, "boom");
	assert.equal(events(workflow.id, "usage.snapshot").length, count);
});

test("step.started of a standalone step names its agent and model; an agent step's does not", async () => {
	const { workflow, before, own } = await dispatched({ standaloneRunner: "cursor", standaloneModel: "gpt-5" });
	const started = (step: Step) => events(workflow.id, "step.started").find((e) => e.data.step_id === step.id)!.data;
	assert.equal(started(own).standalone, true);
	assert.equal(started(own).runner, "cursor");
	assert.equal(started(own).model, "gpt-5");
	for (const key of ["standalone", "runner", "model"]) assert.equal(key in started(before), false);
	const inherited = await dispatched();
	const event = events(inherited.workflow.id, "step.started").find((e) => e.data.step_id === inherited.own.id)!.data;
	assert.equal(event.runner, "claude");
	assert.equal(event.model, "haiku");
});

// --- 9. cleanup -------------------------------------------------------------------------------------

test("removing the step removes its hook, and no other", async () => {
	const { workflow, own, hook } = await dispatched();
	const other = await dispatched();
	await fail(own, "boom", "own-session");
	reopenStep(workflow.id, own.id, log);
	assert.ok(hooks()[hook]);
	removeStep(workflow.id, own.id);
	assert.equal(hooks()[hook], undefined);
	assert.ok(hooks()[workflow.agentName], "the workflow's own hook stays");
	assert.ok(hooks()[other.hook], "and so does another workflow's standalone one");
});

test("a step that stops being standalone loses its hook", async () => {
	const { workflow, own, hook } = await dispatched();
	await fail(own, "boom", "own-session");
	reopenStep(workflow.id, own.id, log);
	assert.ok(hooks()[hook]);
	editStep(workflow.id, own.id, own.description, { kind: "task" });
	assert.equal(hooks()[hook], undefined);
	await runStep(workflow.id, own.id, cfg, log);
	assert.equal(lastPost(workflow.agentName).body.jobId, own.id, "and runs in the main conversation");
	assert.equal(lastPost(workflow.agentName).headers.sessionid, "main-session");
});

test("deleting the workflow leaves no hook of it behind", async () => {
	const { workflow, own, hook } = await dispatched();
	const other = await dispatched();
	const second = addStep(workflow.id, "another standalone step", { kind: "standalone" });
	await fail(own, "boom", "own-session");
	await runStep(workflow.id, second.id, cfg, log);
	await fail(second, "boom", "second-session");
	assert.ok(hooks()[hook] && hooks()[ownHook(workflow, second)]);
	removeWorkflow(workflow.id);
	assert.deepEqual(Object.keys(hooks()).filter((name) => name.startsWith(workflow.agentName)), []);
	assert.ok(hooks()[other.hook]);
});

// --- 10. everything else is as it was ---------------------------------------------------------------

test("a clone keeps the step standalone, with its settings and a hook name of its own", () => {
	const { workflow, own } = threeSteps({ standaloneRunner: "cursor", standaloneModel: "gpt-5", standalonePermissionMode: "plan", standaloneSandbox: "docker" });
	const clone = cloneWorkflow(workflow.id);
	const copy = listSteps(clone.id).find((s) => s.description === own.description)!;
	assert.equal(copy.kind, "standalone");
	assert.equal(copy.standaloneRunner, "cursor");
	assert.equal(copy.standaloneModel, "gpt-5");
	assert.equal(copy.standalonePermissionMode, "plan");
	assert.equal(copy.standaloneSandbox, "docker");
	assert.notEqual(ownHook(clone, copy), ownHook(workflow, own));
});

test("an agent step still runs on its workflow's hook and conversation, subagent and all", async () => {
	const workflow = createWorkflow(`QA agent only ${++seq}`, { workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")), runner: "claude" });
	const first = addStep(workflow.id, "one", { acceptanceCriteria: "it works", maxRetries: 1 });
	const second = addStep(workflow.id, "two");
	await startWorkflow(workflow.id, cfg, log, [first.id, second.id]);
	const sent = () => posts(workflow.agentName);
	assert.equal(sent().length, 1);
	assert.equal(sent()[0]!.headers.sessionid, undefined);
	assert.equal(
		sent()[0]!.body.input,
		// A workflow with no background: its first turn opens with the memory pointer alone.
		`${memoryPointerLine(`http://${cfg.host}:${cfg.port}`)}\n\n---\n\none\n\nThe result of this step MUST satisfy the following acceptance criterion, so aim explicitly to meet it: "it works".${stepResultsNote(workflow.agentName)}${SUBAGENT_SUFFIX}`,
	);
	await finish(first, "attempt one", "main-session");
	assert.equal(sent()[1]!.headers.sessionid, "main-session", "the judge");
	await finish(first, REJECT, "main-judged");
	assert.equal(sent()[2]!.headers.sessionid, "main-judged", "the retry follows the judge's session");
	assert.equal(mainSession(workflow), "main-judged");
	await finish(first, "attempt two", "main-session-2");
	await finish(first, PASS, "main-session-2");
	assert.equal(sent().at(-1)!.body.jobId, second.id);
	assert.equal(sent().at(-1)!.headers.sessionid, "main-session-2");
	await finish(second, "done", "main-session-2");
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
	assert.deepEqual(Object.keys(hooks()).filter((name) => name.startsWith(workflow.agentName)), [workflow.agentName]);
	// Even for a judge that (for an agent step) had no session to resume, nothing is added to the prompt.
	const judged = getStep(first.id)!;
	assert.equal(
		composeStepInput(judged, workflow, { mode: "judge", freshSession: true }),
		composeStepInput(judged, workflow, { mode: "judge" }),
	);
});

test("a command step still runs without any agent", async () => {
	const workflow = createWorkflow(`QA command only ${++seq}`, { workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")), runner: "claude" });
	const pipeline = insertPipeline({ source: "name: greet\nsteps:\n  - run: echo hi\n", approve: true });
	const step = addStep(workflow.id, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {} });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the pipeline", 15_000);
	assert.equal(getStep(step.id)?.sessionId, null);
	assert.equal(brokerRequests.filter((r) => r.body.jobId === step.id).length, 0);
	assert.deepEqual(Object.keys(hooks()).filter((name) => name.startsWith(workflow.agentName)), [workflow.agentName]);
});

// --- 11. the API: the settings it takes, and the ones it refuses --------------------------------------

type Json = Record<string, unknown>;

/** One request to the hub, as the operator unless another token is given. */
async function api(method: string, url: string, body?: unknown, token: string = cfg.adminToken): Promise<{ status: number; json: Json }> {
	const res = await fetch(`${hub}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, json: (await res.json()) as Json };
}

/** The same, for one that has to work: the step it answers with. */
async function apiStep(method: string, url: string, body: unknown): Promise<Json> {
	const { status, json } = await api(method, url, body);
	assert.equal(status, 200, JSON.stringify(json));
	return json.step as Json;
}

const FIELDS = ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"] as const;

function fieldsOf(step: Json | Step): unknown[] {
	return FIELDS.map((field) => (step as Json)[field]);
}

/** A model of cursor's, i.e. one that no other agent has. */
const CURSOR_MODEL = enabledModels("cursor", {})[0]!.id;

/** Runs `check` with the machine's answer to a probe replaced, and puts everything back. */
async function withMachine(
	machine: { docker?: boolean; without?: string; copilotToken?: string },
	check: () => Promise<void>,
): Promise<void> {
	const { spawn, adapterExists } = awbImpl;
	const token = process.env.COPILOT_GITHUB_TOKEN;
	try {
		if (machine.docker === false) awbImpl.spawn = (() => exitingWith(1)) as unknown as typeof awbImpl.spawn;
		if (machine.without) awbImpl.adapterExists = (runner) => runner !== machine.without;
		if (machine.copilotToken) process.env.COPILOT_GITHUB_TOKEN = machine.copilotToken;
		if (machine.docker === false) await refreshDockerAvailable(true);
		else await refreshAvailableRunners();
		await check();
	} finally {
		Object.assign(awbImpl, { spawn, adapterExists });
		process.env.COPILOT_GITHUB_TOKEN = token;
		await refreshAvailableRunners();
		await refreshDockerAvailable(true);
	}
}

/** `body` is refused as a new step of `workflow` and as an edit of its standalone step, and neither changes anything. */
async function refused(run: { workflow: Workflow; own: Step }, body: Json, message: RegExp): Promise<void> {
	const steps = listSteps(run.workflow.id);
	const url = `/api/workflows/${run.workflow.id}/steps`;
	const what = JSON.stringify(body);
	const add = await api("POST", url, { kind: "standalone", description: "new", ...body });
	assert.equal(add.status, 400, `POST ${what}`);
	assert.match(String(add.json.error), message, `POST ${what}`);
	const edit = await api("PATCH", `${url}/${run.own.id}`, { description: "edited", ...body });
	assert.equal(edit.status, 400, `PATCH ${what}`);
	assert.match(String(edit.json.error), message, `PATCH ${what}`);
	assert.deepEqual(listSteps(run.workflow.id), steps, `${what} changes nothing`);
}

test("API: a step is created standalone with its four settings, and every payload has them and what they come to", async () => {
	const { workflow, before } = threeSteps();
	const url = `/api/workflows/${workflow.id}/steps`;
	const bare = await apiStep("POST", url, { description: "inherits it all", kind: "standalone" });
	assert.equal(bare.kind, "standalone");
	assert.deepEqual(fieldsOf(bare), [null, null, null, null]);
	assert.equal(bare.useSubagent, false);
	assert.equal(bare.outputDelivered, null);
	assert.deepEqual(bare.standaloneEffective, { runner: "claude", model: "haiku", effort: null, permissionMode: "acceptEdits", sandbox: "host" });

	const full = await apiStep("POST", url, {
		description: "settings of its own",
		kind: "standalone",
		useSubagent: false,
		acceptanceCriteria: "it works",
		maxRetries: 2,
		recoverOnFailure: true,
		standaloneRunner: "cursor",
		standaloneModel: CURSOR_MODEL,
		standalonePermissionMode: "plan",
		standaloneSandbox: "docker",
	});
	assert.deepEqual(fieldsOf(full), ["cursor", CURSOR_MODEL, "plan", "docker"]);
	assert.deepEqual(full.standaloneEffective, { runner: "cursor", model: CURSOR_MODEL, effort: null, permissionMode: "plan", sandbox: "docker" });
	assert.equal(full.acceptanceCriteria, "it works");
	assert.equal(full.maxRetries, 2);
	assert.equal(full.recoverOnFailure, true);

	const { json } = await api("GET", `/api/workflows/${workflow.id}`);
	const listed = json.steps as Json[];
	for (const step of [bare, full]) {
		const same = listed.find((s) => s.id === step.id)!;
		assert.deepEqual(fieldsOf(same), fieldsOf(step));
		assert.deepEqual(same.standaloneEffective, step.standaloneEffective);
		assert.equal(same.outputDelivered, null);
	}
	const agent = listed.find((s) => s.id === before.id)!;
	assert.deepEqual(fieldsOf(agent), [null, null, null, null]);
	assert.equal(agent.standaloneEffective, null, "an agent step has no settings of its own to fill in");
	assert.equal(agent.outputDelivered, null);
});

test("API: a payload says whether the output reached the conversation", async () => {
	const { workflow, before, own, after } = threeSteps();
	const last = addStep(workflow.id, "The last step, standalone too", { kind: "standalone" });
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id, after.id, last.id]);
	await finish(before, "done", "main-session");
	const delivered = async (step: Step) => {
		const { json } = await api("GET", `/api/workflows/${workflow.id}`);
		return (json.steps as Json[]).find((s) => s.id === step.id)!.outputDelivered;
	};
	assert.equal(await delivered(own), null, "it has no output yet");
	await finish(own, "the output", "own-session");
	assert.equal(await delivered(own), true, "the next agent step took it along");
	await finish(after, "done", "main-session");
	await finish(last, "its output", "last-session");
	assert.equal(getStep(last.id)?.status, "done");
	assert.equal(await delivered(last), false, "no agent step came after it");
});

test("API: each setting is edited on its own, null or blank inherits again, and the rest stays", async () => {
	const { workflow, own } = threeSteps();
	const edit = (body: Json) => apiStep("PATCH", `/api/workflows/${workflow.id}/steps/${own.id}`, { description: own.description, ...body });
	assert.deepEqual(fieldsOf(await edit({ standaloneModel: "opus" })), [null, "opus", null, null]);
	assert.deepEqual(fieldsOf(await edit({ standalonePermissionMode: "readOnly" })), [null, "opus", "readOnly", null]);
	assert.deepEqual(fieldsOf(await edit({ standaloneSandbox: "docker" })), [null, "opus", "readOnly", "docker"]);
	const own2 = await edit({ standaloneRunner: "copilot", standaloneModel: null });
	assert.deepEqual(fieldsOf(own2), ["copilot", null, "readOnly", "docker"]);
	assert.deepEqual(own2.standaloneEffective, { runner: "copilot", model: null, effort: null, permissionMode: "readOnly", sandbox: "docker" });
	assert.deepEqual(fieldsOf(await edit({ description: "only the text" })), ["copilot", null, "readOnly", "docker"]);
	assert.deepEqual(
		fieldsOf(await edit({ standaloneRunner: "", standalonePermissionMode: "  ", standaloneSandbox: null })),
		[null, null, null, null],
	);
});

test("API: a pending step becomes standalone and back, which clears its settings", async () => {
	const { workflow, before } = threeSteps();
	const edit = (body: Json) => apiStep("PATCH", `/api/workflows/${workflow.id}/steps/${before.id}`, { description: before.description, ...body });
	const standalone = await edit({ kind: "standalone", standaloneModel: "opus", standalonePermissionMode: "plan" });
	assert.equal(standalone.kind, "standalone");
	assert.equal(standalone.useSubagent, false);
	assert.deepEqual(fieldsOf(standalone), [null, "opus", "plan", null]);
	const task = await edit({ kind: "task" });
	assert.equal(task.kind, "task");
	assert.equal(task.useSubagent, true);
	assert.deepEqual(fieldsOf(task), [null, null, null, null]);
	assert.equal(task.standaloneEffective, null);
	assert.deepEqual(fieldsOf(await edit({ kind: "standalone" })), [null, null, null, null], "for good");
});

test("API: a setting that does not exist, or that could not run, is a 400 that says which", async () => {
	const run = threeSteps({ standaloneModel: "opus" });
	// A value the field cannot have.
	await refused(run, { standaloneRunner: "gpt" }, /^invalid standaloneRunner \(allowed: claude, free-code, cursor, copilot, codex\)$/);
	await refused(run, { standalonePermissionMode: "yolo" }, /^invalid standalonePermissionMode \(allowed: readOnly, acceptEdits, .*bypassPermissions\)$/);
	await refused(run, { standaloneSandbox: "vm" }, /^invalid standaloneSandbox \(allowed: host, docker\)$/);
	await refused(run, { standaloneModel: "two words" }, /^invalid standaloneModel id$/);
	for (const field of FIELDS) await refused(run, { [field]: 5 }, new RegExp(`^${field} must be a string or null$`));
	// A model of no agent, of another agent, and one that fits the workflow's agent but not the step's.
	await refused(run, { standaloneModel: "gpt-nine-thousand" }, /^standaloneModel: model 'gpt-nine-thousand' is not enabled for claude /);
	await refused(run, { standaloneModel: CURSOR_MODEL }, /is not enabled for claude /);
	await refused(run, { standaloneRunner: "cursor", standaloneModel: "opus" }, /^standaloneModel: model 'opus' is not enabled for cursor /);
	const edit = await api("PATCH", `/api/workflows/${run.workflow.id}/steps/${run.own.id}`, { description: "x", standaloneRunner: "cursor" });
	assert.equal(edit.status, 400, "the model it already had is checked against its new agent");
	assert.match(String(edit.json.error), /model 'opus' is not enabled for cursor/);
	// A setting of another kind.
	await refused(run, { useSubagent: true }, /without a subagent/);
	await refused(run, { pipelineId: "p" }, /only a command step has a pipeline/);
	await refused(run, { pipelineInputs: { dirs: "." } }, /only a command step has a pipeline/);
	await refused(run, { onSuccessTask: "t" }, /on-success/);
	await refused(run, { onFailureTask: "t" }, /on-success|on-failure/);
	await refused(run, { kind: "context" }, /^kind must be "task", "command" or "standalone"$/);
	await refused(run, { kind: "nope" }, /^kind must be/);
	await refused(run, { description: " " }, /description is required/);
});

test("API: a standalone setting on a step of another kind is a 400", async () => {
	const { workflow, before } = threeSteps();
	const url = `/api/workflows/${workflow.id}/steps`;
	const pipeline = insertPipeline({ source: "name: hi\nsteps:\n  - run: echo hi\n", approve: true });
	const values = { standaloneRunner: "cursor", standaloneModel: "opus", standalonePermissionMode: "plan", standaloneSandbox: "docker" };
	const count = listSteps(workflow.id).length;
	for (const field of FIELDS) {
		const message = new RegExp(`^only a standalone step has ${field}$`);
		const bad = { description: "x", [field]: values[field] };
		for (const body of [bad, { ...bad, kind: "task" }, { ...bad, kind: "command", pipelineId: pipeline.id }]) {
			const add = await api("POST", url, body);
			assert.equal(add.status, 400, JSON.stringify(body));
			assert.match(String(add.json.error), message);
		}
		const edit = await api("PATCH", `${url}/${before.id}`, bad);
		assert.equal(edit.status, 400);
		assert.match(String(edit.json.error), message);
	}
	assert.equal(listSteps(workflow.id).length, count);
	assert.equal(getStep(before.id)?.description, before.description);
});

test("API: an agent that is not installed is a 400, unless the step runs it in docker", async () => {
	const run = threeSteps();
	await withMachine({ without: "free-code" }, async () => {
		await refused(run, { standaloneRunner: "free-code" }, /^runner 'free-code' is not installed on this host /);
		await refused(run, { standaloneRunner: "free-code", standaloneSandbox: "host" }, /is not installed/);
		await apiStep("POST", `/api/workflows/${run.workflow.id}/steps`, {
			description: "its image ships it",
			kind: "standalone",
			standaloneRunner: "free-code",
			standaloneSandbox: "docker",
		});
	});
});

test("API: docker that is not there, and copilot in docker without a usable token, are a 400", async () => {
	const run = threeSteps();
	await withMachine({ docker: false }, async () => {
		await refused(run, { standaloneSandbox: "docker" }, /^docker is not available on this host /);
	});
	await withMachine({ copilotToken: "ghp_a_classic_token" }, async () => {
		await refused(run, { standaloneRunner: "copilot", standaloneSandbox: "docker" }, /needs a GitHub token/);
		const inDocker = threeSteps({}, { sandbox: "docker" });
		await refused(inDocker, { standaloneRunner: "copilot" }, /needs a GitHub token/);
		await apiStep("PATCH", `/api/workflows/${run.workflow.id}/steps/${run.own.id}`, { description: "on the host it has its own login", standaloneRunner: "copilot" });
	});
});

test("API: a workflow whose hook is not on this machine has nothing to inherit from", async () => {
	const { workflow, before, own } = threeSteps();
	const agent = addStep(workflow.id, "an agent step");
	open().prepare("UPDATE workflows SET hook_url = ? WHERE id = ?").run("http://example.com/hook/elsewhere", workflow.id);
	await refused({ workflow: getWorkflow(workflow.id)!, own }, {}, /hook is not on this machine/);
	const url = `/api/workflows/${workflow.id}/steps`;
	const toStandalone = await api("PATCH", `${url}/${before.id}`, { description: "x", kind: "standalone" });
	assert.equal(toStandalone.status, 400);
	const { json } = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal((json.steps as Json[]).find((s) => s.id === own.id)!.standaloneEffective, null);
	await apiStep("PATCH", `${url}/${agent.id}`, { description: "its agent steps are still editable" });
});

// --- 12. who may ask for more than the workflow has ------------------------------------------------------

/** What one workflow's standalone step may ask for without a yes, and what needs one. */
const ESCALATIONS: { workflow: string; options: WorkflowOptions; free: Json[]; asks: [Json, RegExp][] }[] = [
	{
		workflow: "a read-only workflow on the host",
		options: { permissionMode: undefined },
		free: [
			{},
			{ standalonePermissionMode: "readOnly" },
			{ standalonePermissionMode: "plan" },
			{ standaloneSandbox: "docker" },
			{ standaloneSandbox: "host" },
			{ standaloneRunner: "cursor" },
			{ standaloneModel: "opus" },
		],
		asks: ["acceptEdits", "auto", "manual", "dontAsk", "bypassPermissions"].map((mode) => [
			{ standalonePermissionMode: mode },
			new RegExp(`^standalonePermissionMode "${mode}" .*readOnly`),
		]),
	},
	{
		workflow: "an acceptEdits workflow on the host",
		options: { permissionMode: "acceptEdits" },
		free: [{ standalonePermissionMode: "acceptEdits" }, { standalonePermissionMode: "plan" }, { standalonePermissionMode: "readOnly" }],
		asks: [
			[{ standalonePermissionMode: "bypassPermissions" }, /^standalonePermissionMode "bypassPermissions" .*acceptEdits/],
			[{ standalonePermissionMode: "manual", standaloneSandbox: "docker" }, /^standalonePermissionMode "manual" /],
		],
	},
	{
		workflow: "a bypassPermissions workflow on the host",
		options: { permissionMode: "bypassPermissions" },
		free: ["readOnly", "acceptEdits", "auto", "manual", "dontAsk", "plan", "bypassPermissions"].map((mode) => ({ standalonePermissionMode: mode })),
		asks: [],
	},
	{
		workflow: "a bypassPermissions workflow in docker",
		options: { permissionMode: "bypassPermissions", sandbox: "docker" },
		free: [{}, { standaloneSandbox: "docker" }, { standalonePermissionMode: "acceptEdits" }],
		asks: [[{ standaloneSandbox: "host" }, /^standaloneSandbox "host" .*docker sandbox/]],
	},
	{
		workflow: "an acceptEdits workflow in docker",
		options: { permissionMode: "acceptEdits", sandbox: "docker" },
		free: [{ standalonePermissionMode: "plan" }],
		asks: [
			[{ standaloneSandbox: "host", standalonePermissionMode: "plan" }, /^standaloneSandbox "host"/],
			[{ standaloneSandbox: "host", standalonePermissionMode: "auto" }, /standaloneSandbox "host".*standalonePermissionMode "auto"/],
		],
	},
];

for (const { workflow: what, options, free, asks } of ESCALATIONS) {
	test(`${what}: what a standalone step may ask for, and what needs acceptBypassRisk`, async () => {
		const run = threeSteps({}, options);
		const url = `/api/workflows/${run.workflow.id}/steps`;
		const own = `${url}/${run.own.id}`;
		const inherited = Object.fromEntries(FIELDS.map((field) => [field, null]));
		for (const fields of free) {
			await apiStep("POST", url, { description: "new", kind: "standalone", ...fields });
			await apiStep("PATCH", own, { description: "edited", ...inherited, ...fields });
		}
		await apiStep("PATCH", own, { description: "back to its workflow's", ...inherited });
		for (const [fields, message] of asks) {
			await refused(run, fields, message);
			await refused(run, { ...fields, acceptBypassRisk: "true" }, /Send acceptBypassRisk: true to confirm you want that\.$/);
			const { json } = await api("POST", url, { description: "new", kind: "standalone", ...fields });
			assert.equal(json.code, "accept_bypass_risk_required", "so a client can offer to confirm it");
			const added = await apiStep("POST", url, { description: "new", kind: "standalone", ...fields, acceptBypassRisk: true });
			assert.equal(added.standalonePermissionMode, fields.standalonePermissionMode ?? null);
			assert.equal(added.standaloneSandbox, fields.standaloneSandbox ?? null);
		}
	});
}

test("editing a step that asks for more needs a yes every time, also for its text alone; taking the privilege back does not", async () => {
	const { workflow, before } = threeSteps();
	const url = `/api/workflows/${workflow.id}/steps`;
	const step = await apiStep("POST", url, { description: "as written", kind: "standalone", standalonePermissionMode: "bypassPermissions", acceptBypassRisk: true });
	const own = `${url}/${step.id}`;
	for (const body of [{ description: "another text" }, { description: "x", standaloneModel: "opus" }, { description: "x", standalonePermissionMode: "manual" }]) {
		const edit = await api("PATCH", own, body);
		assert.equal(edit.status, 400, JSON.stringify(body));
		assert.equal(edit.json.code, "accept_bypass_risk_required");
	}
	assert.equal(getStep(String(step.id))?.description, "as written");
	assert.equal((await apiStep("PATCH", own, { description: "another text", acceptBypassRisk: true })).description, "another text");
	assert.deepEqual(fieldsOf(await apiStep("PATCH", own, { description: "x", standalonePermissionMode: null })), [null, null, null, null]);
	await apiStep("PATCH", own, { description: "nothing left to say yes to" });

	// Switching an agent step to standalone is one more way to ask.
	const switched = { description: "x", kind: "standalone", standalonePermissionMode: "auto" };
	assert.equal((await api("PATCH", `${url}/${before.id}`, switched)).json.code, "accept_bypass_risk_required");
	assert.equal(getStep(before.id)?.kind, "task");
	await apiStep("PATCH", `${url}/${before.id}`, { ...switched, acceptBypassRisk: true });
	// And back to an agent step, with its workflow's privileges, is not.
	assert.equal((await apiStep("PATCH", `${url}/${before.id}`, { description: "x", kind: "task" })).kind, "task");
});

/** Saves a template through the API: an agent step, then a standalone one with these settings. */
async function saveTemplate(fields: Json): Promise<string> {
	const { status, json } = await api("POST", "/api/templates", {
		name: `QA template ${++seq}`,
		tags: [],
		steps: [{ description: "an agent step" }, { description: "a standalone step", kind: "standalone", ...fields }],
	});
	assert.equal(status, 200, "saving one never needs a yes: a template runs nothing");
	return String((json.template as Json).id);
}

function standaloneOf(workflowId: string): Step {
	const step = listSteps(workflowId).find((s) => s.kind === "standalone");
	if (!step) throw new Error("no standalone step");
	return step;
}

test("a template keeps a standalone step's kind and settings", async () => {
	const id = await saveTemplate({ standaloneRunner: "cursor", standaloneModel: CURSOR_MODEL, standalonePermissionMode: "plan" });
	const { json } = await api("GET", `/api/templates/${id}`);
	const steps = (json.template as { steps: Json[] }).steps;
	assert.equal(steps[1]!.kind, "standalone");
	assert.equal(steps[1]!.useSubagent, false);
	assert.deepEqual(fieldsOf(steps[1]!), ["cursor", CURSOR_MODEL, "plan", null]);
	assert.equal("standaloneRunner" in steps[0]!, false, "and an agent step has none");
});

test("applying a template needs a yes when its standalone step asks for more, and adds nothing without one", async () => {
	const id = await saveTemplate({ standalonePermissionMode: "bypassPermissions", standaloneModel: "opus" });
	const apply = (workflowId: string, body: Json = {}) => api("POST", `/api/workflows/${workflowId}/steps/from-template`, { templateId: id, ...body });
	const workflow = createWorkflow(`QA apply ${++seq}`, { runner: "claude", permissionMode: "acceptEdits" });
	for (const body of [{}, { acceptBypassRisk: false }, { acceptBypassRisk: "true" }]) {
		const refusal = await apply(workflow.id, body);
		assert.equal(refusal.status, 400);
		assert.equal(refusal.json.code, "accept_bypass_risk_required");
		assert.match(String(refusal.json.error), /^template step "a standalone step": standalonePermissionMode "bypassPermissions"/);
		assert.deepEqual(listSteps(workflow.id), [], "not even the agent step before it");
	}
	const applied = await apply(workflow.id, { acceptBypassRisk: true });
	assert.equal(applied.status, 200);
	assert.deepEqual(fieldsOf((applied.json.steps as Json[])[1]!), [null, "opus", "bypassPermissions", null]);
	// The same template, in a workflow that already has as much.
	const bypassing = createWorkflow(`QA apply ${++seq}`, { runner: "claude", permissionMode: "bypassPermissions" });
	assert.equal((await apply(bypassing.id)).status, 200);
	assert.equal(standaloneOf(bypassing.id).standalonePermissionMode, "bypassPermissions");
});

test("creating a workflow from a template needs the same yes, and creates nothing without it", async () => {
	const id = await saveTemplate({ standaloneSandbox: "host" });
	const body = { name: `QA from template ${++seq}`, templateId: id, runner: "claude", workdir: tmpHome };
	const count = db.listWorkflows().length;
	const refusal = await api("POST", "/api/workflows", { ...body, sandbox: "docker" });
	assert.equal(refusal.status, 400);
	assert.equal(refusal.json.code, "accept_bypass_risk_required");
	assert.match(String(refusal.json.error), /template step "a standalone step": standaloneSandbox "host"/);
	assert.equal(db.listWorkflows().length, count);
	const accepted = await api("POST", "/api/workflows", { ...body, sandbox: "docker", acceptBypassRisk: true });
	assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
	assert.equal(standaloneOf(String((accepted.json.workflow as Json).id)).standaloneSandbox, "host");
	const onHost = await api("POST", "/api/workflows", body);
	assert.equal(onHost.status, 200, "on the host, the host is nothing more");
});

test("a template whose standalone step could not run here is refused whole", async () => {
	const id = await saveTemplate({ standaloneModel: "gpt-nine-thousand" });
	const workflow = createWorkflow(`QA apply ${++seq}`, { runner: "claude" });
	const count = db.listWorkflows().length;
	for (const answer of [
		await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: id, acceptBypassRisk: true }),
		await api("POST", "/api/workflows", { name: "QA never created", templateId: id, runner: "claude", workdir: tmpHome, acceptBypassRisk: true }),
	]) {
		assert.equal(answer.status, 400);
		assert.match(String(answer.json.error), /^template step "a standalone step": standaloneModel: model 'gpt-nine-thousand' is not enabled/);
	}
	assert.deepEqual(listSteps(workflow.id), []);
	assert.equal(db.listWorkflows().length, count);
});

test("cloning needs the yes when the clone's standalone step asks for more than the clone has, and leaves nothing behind without it", async () => {
	const source = threeSteps({ standalonePermissionMode: "bypassPermissions", standaloneModel: "opus" }, { permissionMode: "bypassPermissions" });
	const clone = (workflowId: string, body: Json = {}) => api("POST", `/api/workflows/${workflowId}/clone`, body);
	// The source has as much as its step, and so does a plain copy of it.
	const same = await clone(source.workflow.id);
	assert.equal(same.status, 200, JSON.stringify(same.json));
	assert.deepEqual(fieldsOf((same.json.steps as Json[]).find((s) => s.kind === "standalone")!), [null, "opus", "bypassPermissions", null]);

	// Into lower privileges, its step would keep the old ones.
	const count = db.listWorkflows().length;
	const hookNames = Object.keys(hooks());
	for (const permissionMode of ["", "acceptEdits", "plan"]) {
		const refusal = await clone(source.workflow.id, { name: "QA lower", permissionMode });
		assert.equal(refusal.status, 400, `permissionMode ${permissionMode}`);
		assert.equal(refusal.json.code, "accept_bypass_risk_required");
		assert.match(String(refusal.json.error), /standalonePermissionMode "bypassPermissions"/);
	}
	assert.equal(db.listWorkflows().length, count);
	assert.deepEqual(Object.keys(hooks()), hookNames);
	const accepted = await clone(source.workflow.id, { name: "QA lower", permissionMode: "acceptEdits", acceptBypassRisk: true });
	assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
	const lower = String((accepted.json.workflow as Json).id);
	assert.equal(standaloneOf(lower).standalonePermissionMode, "bypassPermissions");

	// The yes was for that workflow, not for the next copy of it.
	assert.equal((await clone(lower)).json.code, "accept_bypass_risk_required");
	assert.equal((await clone(lower, { acceptBypassRisk: true })).status, 200);

	// And into a container, the host is more.
	const host = threeSteps({ standaloneSandbox: "host" });
	assert.equal((await clone(host.workflow.id, { name: "QA contained", sandbox: "docker" })).json.code, "accept_bypass_risk_required");
});

test("a clone with another agent keeps a model only where the step brings its agent along", async () => {
	const inherits = threeSteps({ standaloneModel: "opus" });
	const other = cloneWorkflow(inherits.workflow.id, { name: "QA another agent", runner: "cursor" });
	assert.equal(standaloneOf(other.id).standaloneModel, null, "an id of claude's is none of cursor's");
	const brings = threeSteps({ standaloneRunner: "claude", standaloneModel: "opus" });
	const keeps = cloneWorkflow(brings.workflow.id, { name: "QA another agent", runner: "cursor" });
	assert.deepEqual(fieldsOf(standaloneOf(keeps.id)), ["claude", "opus", null, null]);
});

test("the next run of a schedule keeps a step the operator already said yes to", () => {
	const { workflow } = threeSteps({ standalonePermissionMode: "bypassPermissions", acceptBypassRisk: true });
	setSchedule(workflow.id, { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid" }, { now: new Date("2026-09-30T12:00:00.000Z") });
	db.updateWorkflowSchedule(workflow.id, { scheduleState: "fired", nextRunAt: null });
	const next = cloneScheduledInstance(workflow.id, "2026-10-01T07:00:00.000Z");
	assert.equal(standaloneOf(next.id).standalonePermissionMode, "bypassPermissions");
});

// --- 13. the Failure recovery never may ------------------------------------------------------------------

/** A running recovery of a workflow's first step: its token, its prompt and its API. */
async function recovering(run: { workflow: Workflow; before: Step }) {
	db.updateStepRecoveryConfig(run.before.id, { recoverOnFailure: true });
	db.updateStepConfig(run.before.id, { ...getStep(run.before.id)!, acceptanceCriteria: "out.txt exists" });
	await startWorkflow(run.workflow.id, cfg, log, [run.before.id]);
	await finish(run.before, "attempt", "main-session");
	await finish(run.before, REJECT, "main-session");
	return recoveryOf(run.workflow);
}

async function recoveryOf(workflow: Workflow) {
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	const hook = `${workflow.agentName}-recovery`;
	await until(() => posts(hook).length > 0, "the recovery's dispatch");
	const prompt = lastPost(hook).body.input ?? "";
	const token = /Token: ([0-9a-f]{64})/.exec(prompt)?.[1] ?? "";
	const call = (method: string, url: string, body?: unknown) => api(method, `/api/recovery/${workflow.id}${url}`, body, token);
	const view = async () => (await call("GET", "")).json as { steps: Json[] };
	const step = async (id: string) => (await view()).steps.find((s) => s.id === id)!;
	const end = () => api("POST", `/api/workflows/${workflow.id}/recovery/abort`, {});
	return { prompt, call, view, step, end };
}

test("recovery: it adds and edits the standalone steps that ask for no more than the workflow has", async () => {
	const run = threeSteps();
	const recovery = await recovering(run);
	const seen = await recovery.step(run.own.id);
	assert.equal(seen.kind, "standalone");
	assert.equal(seen.editable, true);
	assert.equal(seen.escalates, null);
	assert.deepEqual(fieldsOf(seen), [null, null, null, null]);
	assert.equal((seen.standaloneEffective as Json).permissionMode, "acceptEdits");

	for (const fields of [{}, { standalonePermissionMode: "readOnly", standaloneModel: "opus" }, { standaloneRunner: "cursor", standaloneSandbox: "docker" }]) {
		const add = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone", description: "check it apart", useSubagent: false, ...fields });
		assert.equal(add.status, 200, JSON.stringify(add.json));
		const stored = getStep(String((add.json.step as Json).id))!;
		assert.equal(stored.kind, "standalone");
		assert.equal(stored.useSubagent, false);
		assert.deepEqual(fieldsOf(stored), FIELDS.map((field) => (fields as Json)[field] ?? null));
	}
	const edit = await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", description: "better", standaloneModel: "opus", standalonePermissionMode: "plan" });
	assert.equal(edit.status, 200, JSON.stringify(edit.json));
	assert.deepEqual(fieldsOf(getStep(run.own.id)!), [null, "opus", "plan", null]);
	assert.ok((edit.json.changes as string[]).includes('standaloneModel: (none) → "opus"'), "and the change is on record");
	assert.equal((await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", standaloneModel: null })).status, 200);
	assert.equal(getStep(run.own.id)?.standaloneModel, null);
	await recovery.end();
});

test("recovery: a step that asks for more is refused, created or edited, whatever it sends", async () => {
	const run = threeSteps();
	const escalating = addStep(run.workflow.id, "as the operator wrote it", {
		kind: "standalone",
		standalonePermissionMode: "bypassPermissions",
		acceptBypassRisk: true,
	});
	const recovery = await recovering(run);
	const count = listSteps(run.workflow.id).length;
	for (const standalonePermissionMode of ["auto", "manual", "dontAsk", "bypassPermissions"]) {
		const add = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone", description: "x", standalonePermissionMode });
		assert.equal(add.status, 400, standalonePermissionMode);
		assert.match(JSON.stringify(add.json), /Only the operator may create or edit a step like that/);
		const edit = await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", standalonePermissionMode });
		assert.equal(edit.status, 400, standalonePermissionMode);
		assert.match(JSON.stringify(edit.json), /Only the operator/);
	}
	// A yes of its own is not the operator's, and is not even read.
	for (const body of [
		{ kind: "standalone", description: "x", standalonePermissionMode: "bypassPermissions", acceptBypassRisk: true },
		{ kind: "standalone", description: "x", acceptBypassRisk: true },
	]) {
		const add = await recovery.call("POST", "/steps", { reason: "r", ...body });
		assert.equal(add.status, 400);
		assert.match(JSON.stringify(add.json), /acceptBypassRisk/);
	}
	assert.equal(listSteps(run.workflow.id).length, count);
	assert.deepEqual(fieldsOf(getStep(run.own.id)!), [null, null, null, null]);

	// The one that already does: not its settings, not its text, not even to take the privilege away.
	const seen = await recovery.step(escalating.id);
	assert.equal(seen.editable, false);
	assert.match(String(seen.escalates), /^standalonePermissionMode "bypassPermissions"/);
	for (const body of [{ description: "do something else" }, { acceptanceCriteria: "anything" }, { maxRetries: 9 }, { standalonePermissionMode: null }]) {
		const edit = await recovery.call("PATCH", `/steps/${escalating.id}`, { reason: "r", ...body });
		assert.equal(edit.status, 400, JSON.stringify(body));
		assert.match(JSON.stringify(edit.json), /Only the operator/);
	}
	const { description, acceptanceCriteria, maxRetries, standalonePermissionMode } = getStep(escalating.id)!;
	assert.deepEqual(
		[description, acceptanceCriteria, maxRetries, standalonePermissionMode],
		["as the operator wrote it", null, 0, "bypassPermissions"],
	);
	await recovery.end();
});

test("recovery: in a docker workflow, the host is out of its reach too", async () => {
	const run = threeSteps({}, { sandbox: "docker", permissionMode: "bypassPermissions" });
	const recovery = await recovering(run);
	const add = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone", description: "x", standaloneSandbox: "host" });
	assert.equal(add.status, 400);
	assert.match(JSON.stringify(add.json), /standaloneSandbox \\"host\\".*Only the operator/);
	assert.equal((await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", standaloneSandbox: "host" })).status, 400);
	assert.equal((await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", standaloneSandbox: "docker", standalonePermissionMode: "acceptEdits" })).status, 200);
	await recovery.end();
});

test("recovery: the settings are checked like the operator's", async () => {
	const run = threeSteps();
	const recovery = await recovering(run);
	const count = listSteps(run.workflow.id).length;
	for (const [body, message] of [
		[{ standaloneModel: "gpt-nine-thousand" }, /not enabled for claude/],
		[{ standaloneRunner: "gpt" }, /invalid standaloneRunner/],
		[{ standaloneSandbox: "vm" }, /invalid standaloneSandbox/],
		[{ standaloneModel: 5 }, /standaloneModel must be a string or null/],
		[{ useSubagent: true }, /subagent/],
		[{ pipelineInputs: {} }, /belong to command steps/],
		[{ onFailureTask: "t" }, /belong to command steps/],
	] as [Json, RegExp][]) {
		const add = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone", description: "x", ...body });
		assert.equal(add.status, 400, JSON.stringify(body));
		assert.match(JSON.stringify(add.json), message);
		const edit = await recovery.call("PATCH", `/steps/${run.own.id}`, { reason: "r", ...body });
		assert.equal(edit.status, 400, JSON.stringify(body));
		assert.match(JSON.stringify(edit.json), message);
	}
	const bare = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone" });
	assert.equal(bare.status, 400, "a description is required");
	// A step of another kind has none of these, and no recovery changes a kind.
	const onTask = await recovery.call("PATCH", `/steps/${run.after.id}`, { reason: "r", standaloneModel: "opus" });
	assert.equal(onTask.status, 400);
	assert.match(JSON.stringify(onTask.json), /belong to standalone steps/);
	assert.equal((await recovery.call("POST", "/steps", { reason: "r", description: "x", standaloneModel: "opus" })).status, 400);
	assert.equal((await recovery.call("PATCH", `/steps/${run.after.id}`, { reason: "r", kind: "standalone" })).status, 400);
	assert.equal((await recovery.call("POST", "/steps", { reason: "r", description: "x", kind: "context" })).status, 400);
	assert.equal(listSteps(run.workflow.id).length, count);
	await withMachine({ docker: false }, async () => {
		const add = await recovery.call("POST", "/steps", { reason: "r", kind: "standalone", description: "x", standaloneSandbox: "docker" });
		assert.equal(add.status, 400);
		assert.match(JSON.stringify(add.json), /docker is not available/);
	});
	await recovery.end();
});

test("recovery: its prompt explains the kind, its settings and what is out of reach", async () => {
	const run = threeSteps();
	const { prompt, end } = await recovering(run);
	assert.match(prompt, /- kind: agent task\n/);
	assert.match(prompt, /A step of kind "standalone" is an agent task that runs OUTSIDE this workflow's conversation/);
	for (const field of FIELDS) assert.ok(prompt.includes(field), field);
	assert.match(prompt, /readOnly, acceptEdits, auto, manual, dontAsk, plan, bypassPermissions/);
	assert.match(prompt, /You can never create or edit a standalone step that asks for MORE than this workflow has/);
	assert.match(prompt, /even an edit of its text/);
	assert.doesNotMatch(prompt, /OUT OF YOUR REACH/);
	// Its example works as it is, once its placeholders are filled in.
	const example = /curl -s -X POST [^\n]* -d '(\{[^\n]*"kind":"standalone"[^\n]*\})'/.exec(prompt);
	assert.ok(example, "a request to copy");
	const recovery = await recoveryOf(run.workflow);
	const added = await recovery.call("POST", "/steps", JSON.parse(example[1]!.replace("<step id>", run.before.id)));
	assert.equal(added.status, 200, JSON.stringify(added.json));
	assert.equal((added.json.step as Json).kind, "standalone");
	await end();
});

test("recovery: of a standalone step that asks for more itself, it fixes the plan around it and relaunches", async () => {
	const { workflow, before, own } = threeSteps({
		acceptanceCriteria: "out.txt exists",
		recoverOnFailure: true,
		standalonePermissionMode: "bypassPermissions",
		acceptBypassRisk: true,
	});
	await startWorkflow(workflow.id, cfg, log, [before.id, own.id]);
	await finish(before, "done", "main-session");
	await finish(own, "attempt", "own-session");
	await finish(own, REJECT, "own-session");
	const recovery = await recoveryOf(workflow);
	assert.match(recovery.prompt, /- kind: standalone /);
	assert.match(recovery.prompt, /standaloneRunner: inherited, standaloneModel: inherited, standalonePermissionMode: bypassPermissions, standaloneSandbox: inherited/);
	assert.match(recovery.prompt, /OUT OF YOUR REACH: standalonePermissionMode "bypassPermissions"/);
	assert.equal((await recovery.call("PATCH", `/steps/${own.id}`, { reason: "r", description: "something else" })).status, 400);
	const added = await recovery.call("POST", "/steps", { reason: "r", description: "prepare it", afterStepId: before.id });
	assert.equal(added.status, 200, JSON.stringify(added.json));
	const relaunched = await recovery.call("POST", "/relaunch", { summary: "a step before it" });
	assert.equal(relaunched.status, 200, JSON.stringify(relaunched.json));
	assert.equal(getStep(own.id)?.status, "pending");
	assert.equal(getStep(own.id)?.description, "The standalone step");
	assert.equal(getStep(own.id)?.standalonePermissionMode, "bypassPermissions", "what the operator allowed still stands");
});

test("every exec prompt of a standalone step ends with the memory pointer line; the judge's does not, and the stored context never has it", async () => {
	const { workflow, own, hook } = await dispatched({ acceptanceCriteria: "out.txt exists", maxRetries: 1 }, { conversationContext: CONTEXT });
	const pointer = memoryPointerLine(`http://${cfg.host}:${cfg.port}`);
	assert.match(pointer, /^The operator keeps standing rules for Target workflows in the Target memory: read it with the Target MCP tool `read_memory`/);
	assert.ok(pointer.includes(`(or \`GET http://${cfg.host}:${cfg.port}/api/memory/workflows\` with the hub's admin token)`));

	const first = String(lastPost(hook).body.input);
	assert.match(first, new RegExp(CONTEXT));
	assert.ok(first.endsWith(`\n\n${pointer}`), first);
	assert.equal(first.split("read_memory").length - 1, 1, "once, at the end, not also in the background");

	await finish(own, "attempt one", "own-session");
	assert.doesNotMatch(String(lastPost(hook).body.input), /read_memory/, "the judge's prompt");
	await finish(own, REJECT, "own-session");
	const retry = String(lastPost(hook).body.input);
	assert.match(retry, /did not pass the acceptance evaluation/);
	assert.ok(retry.endsWith(`\n\n${pointer}`), "the retry resumes its own session and still ends with it");

	assert.equal(getWorkflow(workflow.id)!.conversationContext, CONTEXT, "stored as the operator wrote it");
	// The workflow's own agent steps get it from the context step only.
	assert.doesNotMatch(composeStepInput(getStep(own.id)!, getWorkflow(workflow.id)!, { mode: "exec" }), /read_memory/, "no hub URL, no line");
});

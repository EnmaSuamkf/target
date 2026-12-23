/**
 * Agent skill + MCP sync.
 */
import * as assert from "node:assert/strict";
import fsDefault from "node:fs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import * as cp from "node:child_process";
import { repoRoot, writeJsonFile } from "./repo-paths.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-"));
process.env.TARGET_HOME = path.join(tmpHome, ".target");
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });
fs.writeFileSync(
	path.join(process.env.TARGET_HOME, "config.json"),
	`${JSON.stringify({ host: "127.0.0.1", port: 8893, adminToken: "sync-test-token" })}\n`,
);

// Real `claude` binary (if any), resolved before the stubs below shadow it on PATH.
const realClaude = (process.env.PATH ?? "")
	.split(path.delimiter)
	.map((dir) => path.join(dir, "claude"))
	.find((candidate) => {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return fs.statSync(candidate).isFile();
		} catch {
			return false;
		}
	});

// Stub runner CLIs so sync tests do not depend on host-installed agents (CI has none).
const mockBin = fs.mkdtempSync(path.join(os.tmpdir(), "target-mock-runners-"));
for (const name of ["agent", "claude", "free-code", "copilot"]) {
	fs.writeFileSync(path.join(mockBin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}
fs.writeFileSync(path.join(mockBin, "codex"), '#!/bin/sh\nif [ "$2" = list ]; then echo "[]"; fi\n', { mode: 0o755 });
process.env.PATH = `${mockBin}${path.delimiter}${process.env.PATH ?? ""}`;

const { syncSkills, syncMcp, TARGET_SKILL_VERSION } = await import("./agent-sync.ts");

test("syncSkills writes skill files for installed runners (Cursor under ~/.cursor/skills, not the managed skills-cursor)", () => {
	const actions = syncSkills({ homeDir: tmpHome, repoDir: repoRoot(), force: true });
	assert.ok(actions.some((a) => a.harness === "cursor" && a.action === "synced"));
	const workflowsPath = path.join(tmpHome, ".cursor/skills/target-workflows/SKILL.md");
	const createPath = path.join(tmpHome, ".cursor/skills/create-workflow/SKILL.md");
	assert.ok(fs.existsSync(workflowsPath));
	assert.ok(fs.existsSync(createPath));
	assert.match(fs.readFileSync(workflowsPath, "utf8"), new RegExp(`TARGET_SKILL_VERSION: "${TARGET_SKILL_VERSION}"`));
	assert.match(fs.readFileSync(createPath, "utf8"), /name: create-workflow/);
	assert.ok(!fs.existsSync(path.join(tmpHome, ".cursor/skills-cursor/target-workflows/SKILL.md")), "nothing written to Cursor's managed folder");
	for (const runner of ["cursor", "claude", "copilot", "free-code", "codex"]) {
		assert.ok(
			actions.some((a) => a.harness === runner && a.action === "synced" && a.path.endsWith(path.join("create-workflow", "SKILL.md"))),
			`${runner} got create-workflow`,
		);
		assert.ok(
			actions.some((a) => a.harness === runner && a.action === "synced" && a.path.endsWith(path.join("build-workflow", "SKILL.md"))),
			`${runner} got build-workflow`,
		);
	}
});

test("skill version: the bundled skills and agent-sync agree on TARGET_SKILL_VERSION 17", () => {
	assert.equal(TARGET_SKILL_VERSION, "17");
	for (const name of ["build-workflow", "create-workflow", "target", "target-workflows"]) {
		const source = fs.readFileSync(path.join(repoRoot(), "skills", name, "SKILL.md"), "utf8");
		assert.match(source, /^TARGET_SKILL_VERSION: "17"$/m, `${name} carries the same stamp`);
		assert.match(source, /Failure recovery/, `${name} documents Failure recovery`);
	}
});

test("the /target skill is bundled and synced like the others, with its own name", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-target-"));
	try {
		const actions = syncSkills({ homeDir: home, repoDir: repoRoot(), force: true });
		const dest = path.join(home, ".claude/skills/target/SKILL.md");
		assert.ok(actions.some((a) => a.harness === "claude" && a.action === "synced" && a.path === dest), "claude got target");
		const content = fs.readFileSync(dest, "utf8");
		assert.match(content, /^name: target$/m);
		assert.match(content, /^TARGET_SKILL_VERSION: "17"$/m);
		assert.ok(!content.includes("DRAFT"), "the installed copy is the finished skill, not the draft");
		assert.ok(actions.every((a) => a.path.startsWith(home)), "nothing is written outside the given home");
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("skills: all three explain standalone steps, and that acceptBypassRisk takes the operator's explicit yes", () => {
	for (const name of ["build-workflow", "create-workflow", "target-workflows"]) {
		const source = fs.readFileSync(path.join(repoRoot(), "skills", name, "SKILL.md"), "utf8");
		assert.match(source, /kind: "standalone"/, `${name} names the kind`);
		for (const told of ["standaloneModel", "standalonePermissionMode", "16 KiB", "next agent step"]) {
			assert.ok(source.includes(told), `${name} mentions ${told}`);
		}
		assert.match(source, /not see(?:n)? the chat|\*\*not the chat\*\*/, `${name} says what it doesn't see`);
		assert.match(source, /`acceptBypassRisk[^\n]*explicit yes/, `${name} asks the operator first`);
	}
});

test("skills: the effort is asked right after the model with the live levels, skipped without them, and sent by its exact name", () => {
	const skill = (name: string): string => fs.readFileSync(path.join(repoRoot(), "skills", name, "SKILL.md"), "utf8");
	const create = skill("create-workflow");
	assert.match(create, /Which model\?[^\n]*\*\*Right after it: which effort\?\*\*/, "create-workflow: effort right after the model");
	assert.match(create, /`efforts\[\]`/, "create-workflow: the live levels of list_runners");
	assert.match(create, /\*\*Skip the question when `efforts\[\]` is empty\*\*/);
	assert.match(create, /Then which \*\*Recovery effort\*\*\?/, "create-workflow: recovery effort after the recovery model");
	assert.match(create, /- \*\*Effort\*\* \(right after the model\)/, "create-workflow: a standalone step's effort");
	for (const field of ['"effort": "high"', '"recoveryEffort": "max"', '"standaloneEffort": "xhigh"']) {
		assert.ok(create.includes(field), `create-workflow example sends ${field}`);
	}
	assert.match(create, /whatever the CLI on this machine is configured with, and changing that configuration later changes every workflow without an effort of its own/);

	const target = skill("target");
	assert.match(target, /\*\*Right after the model, its effort\*\*/, "target: the planner's effort after its model");
	assert.match(target, /`effort` and `recoveryEffort`/);
	assert.match(target, /Skip the\s+question when the runner's `efforts\[\]` is empty/);

	const build = skill("build-workflow");
	assert.match(build, /agent → model → \*\*effort\*\* →/, "build-workflow: in its agent questions");
	assert.match(build, /4\. \*\*Effort\*\*, right after the model: the first option is `Inherited from the workflow \(<its effort, or CLI default>\)` when R1 runs the workflow's agent, otherwise `CLI default`; then that runner's live `efforts\[\]`/, "build-workflow: in the PR review");
	assert.match(build, /a chosen level is sent as `standaloneEffort` on the R1 step/);
	assert.match(build, /Leaving `standaloneEffort` out does \*\*not\*\* always mean the CLI default: on the workflow's agent R1 then inherits the workflow's effort/, "build-workflow: what leaving it out means for R1");
	assert.match(build, /otherwise the \*\*CLI default\*\* \(no `effort` \/ `recoveryEffort` sent\)/, "build-workflow: autonomous mode");
	assert.doesNotMatch(build, /not applied|no se pudo aplicar|passes `--model` but no `--effort`/, "build-workflow no longer says the effort cannot be applied");

	const workflows = skill("target-workflows");
	for (const told of ["`effort`", "`recoveryEffort`", "`standaloneEffort`", "`set_workflow_effort`", "`set_recovery_effort`", "/api/workflows/:id/effort", "/api/workflows/:id/recovery-effort"]) {
		assert.ok(workflows.includes(told), `target-workflows documents ${told}`);
	}
});

test("syncSkills rewrites an installed version 6 copy, then reports it unchanged", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-v6-"));
	try {
		const dests = [".claude/skills", ".cursor/skills", ".copilot/skills"].map((dir) => path.join(home, dir, "create-workflow", "SKILL.md"));
		for (const dest of dests) {
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.writeFileSync(dest, '---\nTARGET_SKILL_VERSION: "6"\nname: create-workflow\n---\nold copy\n');
		}
		const first = syncSkills({ homeDir: home, repoDir: repoRoot() });
		for (const dest of dests) {
			assert.ok(first.some((a) => a.path === dest && a.action === "synced"), `${dest} rewritten`);
			const content = fs.readFileSync(dest, "utf8");
			assert.match(content, /^TARGET_SKILL_VERSION: "17"$/m);
			assert.ok(!content.includes("old copy"));
			assert.match(content, /Failure recovery/);
		}
		const second = syncSkills({ homeDir: home, repoDir: repoRoot() });
		for (const dest of dests) {
			assert.ok(second.some((a) => a.path === dest && a.action === "unchanged"), `${dest} unchanged on the second run`);
		}
		assert.ok(!second.some((a) => a.action === "synced" || a.action === "removed"), "a second run changes nothing");
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("syncSkills removes Target's old copies from ~/.cursor/skills-cursor and nothing else there", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-legacy-"));
	try {
		const legacy = path.join(home, ".cursor/skills-cursor");
		const stamped = path.join(legacy, "create-workflow", "SKILL.md");
		const stampedWithExtra = path.join(legacy, "target-workflows", "SKILL.md");
		const extra = path.join(legacy, "target-workflows", "notes.txt");
		const cursorOwn = path.join(legacy, "cursor-builtin", "SKILL.md");
		fs.mkdirSync(path.dirname(stamped), { recursive: true });
		fs.writeFileSync(stamped, '---\nTARGET_SKILL_VERSION: "6"\nname: create-workflow\n---\n');
		fs.mkdirSync(path.dirname(stampedWithExtra), { recursive: true });
		fs.writeFileSync(stampedWithExtra, '---\nTARGET_SKILL_VERSION: "5";\nname: target-workflows\n---\n');
		fs.writeFileSync(extra, "not Target's");
		fs.mkdirSync(path.dirname(cursorOwn), { recursive: true });
		fs.writeFileSync(cursorOwn, "---\nname: cursor-builtin\n---\nCursor's own skill\n");

		// A dry run reports the removal and touches nothing.
		const dry = syncSkills({ homeDir: home, repoDir: repoRoot(), dryRun: true });
		assert.ok(dry.some((a) => a.action === "removed" && a.path === stamped));
		assert.ok(fs.existsSync(stamped));

		const actions = syncSkills({ homeDir: home, repoDir: repoRoot() });
		assert.ok(actions.some((a) => a.harness === "cursor" && a.action === "removed" && a.path === stamped));
		assert.ok(actions.some((a) => a.harness === "cursor" && a.action === "removed" && a.path === stampedWithExtra));
		assert.ok(!fs.existsSync(path.dirname(stamped)), "an emptied skill folder goes too");
		assert.ok(!fs.existsSync(stampedWithExtra));
		assert.ok(fs.existsSync(extra), "a file Target did not write stays");
		assert.ok(fs.existsSync(cursorOwn), "Cursor's own skills are never touched");
		assert.ok(fs.existsSync(path.join(home, ".cursor/skills/create-workflow/SKILL.md")), "the copy now lives in ~/.cursor/skills");

		// A same-named skill WITHOUT Target's stamp is not Target's: it stays.
		const unstamped = path.join(legacy, "create-workflow", "SKILL.md");
		fs.mkdirSync(path.dirname(unstamped), { recursive: true });
		fs.writeFileSync(unstamped, "---\nname: create-workflow\n---\nsomeone else's\n");
		const again = syncSkills({ homeDir: home, repoDir: repoRoot() });
		assert.ok(!again.some((a) => a.action === "removed"));
		assert.ok(fs.existsSync(unstamped));
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("syncSkills installs skills for copilot under ~/.copilot/skills", () => {
	const actions = syncSkills({ homeDir: tmpHome, repoDir: repoRoot(), force: true });
	assert.ok(actions.some((a) => a.harness === "copilot" && a.action === "synced"));
	const createPath = path.join(tmpHome, ".copilot/skills/create-workflow/SKILL.md");
	assert.ok(fs.existsSync(createPath));
	assert.match(fs.readFileSync(createPath, "utf8"), /name: create-workflow/);
});

test("syncSkills skip when version matches", () => {
	syncSkills({ homeDir: tmpHome, repoDir: repoRoot(), force: true });
	const second = syncSkills({ homeDir: tmpHome, repoDir: repoRoot() });
	assert.ok(second.some((a) => a.harness === "cursor" && a.action === "unchanged"));
});

test("syncMcp merges target server into cursor mcp.json", () => {
	const mcpFile = path.join(tmpHome, ".cursor/mcp.json");
	fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
	fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { other: { command: "echo" } } }, null, 2));
	const actions = syncMcp({
		homeDir: tmpHome,
		repoDir: repoRoot(),
		cfg: {
			host: "127.0.0.1",
			port: 8893,
			adminToken: "sync-test-token",
			stepTimeoutMs: 1,
			stepIdleTimeoutMs: 1,
			stepIdleWarnMs: 1,
			stepHardTimeoutMs: 1,
			progressProbeThrottleMs: 1,
			queuedTimeoutMs: 1,
			maxInputBytes: 1024,
		},
		force: true,
	});
	assert.ok(actions.some((a) => a.harness === "cursor" && a.action === "synced"));
	const parsed = JSON.parse(fs.readFileSync(mcpFile, "utf8")) as {
		mcpServers: Record<string, { env?: Record<string, string>; managedBy?: string }>;
	};
	assert.ok(parsed.mcpServers.target);
	assert.equal(parsed.mcpServers.target.env?.TARGET_ADMIN_TOKEN, "sync-test-token");
	assert.equal(parsed.mcpServers.target.managedBy, "target");
	assert.ok(parsed.mcpServers.other);
});

test("syncMcp merges target server into copilot mcp-config.json under mcpServers", () => {
	const mcpFile = path.join(tmpHome, ".copilot/mcp-config.json");
	fs.rmSync(mcpFile, { force: true });
	const actions = syncMcp({
		homeDir: tmpHome,
		repoDir: repoRoot(),
		cfg: {
			host: "127.0.0.1",
			port: 8893,
			adminToken: "sync-test-token",
			stepTimeoutMs: 1,
			stepIdleTimeoutMs: 1,
			stepIdleWarnMs: 1,
			stepHardTimeoutMs: 1,
			progressProbeThrottleMs: 1,
			queuedTimeoutMs: 1,
			maxInputBytes: 1024,
		},
		force: true,
	});
	assert.ok(actions.some((a) => a.harness === "copilot" && a.action === "synced"));
	const parsed = JSON.parse(fs.readFileSync(mcpFile, "utf8")) as {
		mcpServers: Record<string, { env?: Record<string, string> }>;
	};
	assert.equal(parsed.mcpServers.target.env?.TARGET_ADMIN_TOKEN, "sync-test-token");
});

test("syncMcp enables free-code mcp status when configured", () => {
	const mcpFile = path.join(tmpHome, ".free-code/agent/mcp.json");
	fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
	fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }, null, 2));
	syncMcp({
		homeDir: tmpHome,
		repoDir: repoRoot(),
		cfg: {
			host: "127.0.0.1",
			port: 8893,
			adminToken: "sync-test-token",
			stepTimeoutMs: 1,
			stepIdleTimeoutMs: 1,
			stepIdleWarnMs: 1,
			stepHardTimeoutMs: 1,
			progressProbeThrottleMs: 1,
			queuedTimeoutMs: 1,
			maxInputBytes: 1024,
		},
		force: true,
	});
	const status = JSON.parse(
		fs.readFileSync(path.join(tmpHome, ".free-code/agent/mcp-status.json"), "utf8"),
	) as { servers: Record<string, string> };
	assert.equal(status.servers.target, "enabled");
});

test("syncMcp remove drops only target server entry", () => {
	const mcpFile = path.join(tmpHome, ".cursor/mcp-remove.json");
	fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
	fs.writeFileSync(
		mcpFile,
		JSON.stringify({ mcpServers: { target: { managedBy: "target" }, keep: { command: "x" } } }, null, 2),
	);
	// Patch manifest dest temporarily by writing to standard cursor path used in prior test
	const cursorFile = path.join(tmpHome, ".cursor/mcp.json");
	fs.copyFileSync(mcpFile, cursorFile);
	syncMcp({
		homeDir: tmpHome,
		repoDir: repoRoot(),
		remove: true,
		cfg: {
			host: "127.0.0.1",
			port: 8893,
			adminToken: "sync-test-token",
			stepTimeoutMs: 1,
			stepIdleTimeoutMs: 1,
			stepIdleWarnMs: 1,
			stepHardTimeoutMs: 1,
			progressProbeThrottleMs: 1,
			queuedTimeoutMs: 1,
			maxInputBytes: 1024,
		},
	});
	const parsed = JSON.parse(fs.readFileSync(cursorFile, "utf8")) as { mcpServers: Record<string, unknown> };
	assert.equal(parsed.mcpServers.target, undefined);
	assert.ok(parsed.mcpServers.keep);
});

test("writeJsonFile writes atomically and preserves file mode", () => {
	const file = path.join(tmpHome, "mode-check", "state.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "{}\n");
	fs.chmodSync(file, 0o600);
	writeJsonFile(file, { a: 1 });
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 1 });
	assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
});

test("syncMcp skips an unparseable destination without touching it", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-bad-"));
	const bad = "{ not json";
	const cursorFile = path.join(home, ".cursor/mcp.json");
	fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
	fs.writeFileSync(cursorFile, bad);
	for (const remove of [false, true]) {
		const actions = syncMcp({ homeDir: home, repoDir: repoRoot(), force: true, remove });
		const a = actions.find((x) => x.harness === "cursor");
		assert.equal(a?.action, "skipped");
		assert.equal(a?.detail, "unreadable_config");
		assert.equal(fs.readFileSync(cursorFile, "utf8"), bad);
	}
});

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file: string): any {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("syncMcp registers claude-code in ~/.claude.json and migrates the legacy settings entry", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-claude-"));
	const claudeJson = path.join(home, ".claude.json");
	const settings = path.join(home, ".claude", "settings.json");
	const before = {
		numStartups: 7,
		projects: { "/x": { allowedTools: ["a"], history: [1, 2] } },
		history: ["one"],
		mcpServers: { other: { command: "echo", args: ["hi"] } },
	};
	writeJson(claudeJson, before);
	fs.chmodSync(claudeJson, 0o600);
	writeJson(settings, {
		theme: "dark",
		mcpServers: { target: { managedBy: "target", command: "node" }, "mcp-github": { command: "gh" } },
	});

	const actions = syncMcp({ homeDir: home, repoDir: repoRoot() });
	assert.ok(actions.some((a) => a.harness === "claude-code" && a.action === "synced" && a.path === claudeJson));
	const after = readJson(claudeJson);
	assert.ok(path.isAbsolute(after.mcpServers.target.command));
	assert.equal(after.mcpServers.target.command, process.execPath);
	const { target, ...otherServers } = after.mcpServers;
	assert.ok(target);
	assert.deepEqual({ ...after, mcpServers: otherServers }, before);
	assert.equal(fs.statSync(claudeJson).mode & 0o777, 0o600);

	const migrated = readJson(settings);
	assert.equal(migrated.mcpServers.target, undefined);
	assert.deepEqual(migrated.mcpServers["mcp-github"], { command: "gh" });
	assert.equal(migrated.theme, "dark");

	const second = syncMcp({ homeDir: home, repoDir: repoRoot() });
	assert.ok(second.some((a) => a.harness === "claude-code" && a.action === "unchanged" && a.path === claudeJson));

	const removed = syncMcp({ homeDir: home, repoDir: repoRoot(), remove: true });
	assert.ok(removed.some((a) => a.harness === "claude-code" && a.action === "removed" && a.path === claudeJson));
	assert.equal(readJson(claudeJson).mcpServers.target, undefined);
	assert.ok(readJson(claudeJson).mcpServers.other);
});

test("syncMcp leaves an unmanaged legacy target entry alone and --remove cleans both files", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-claude2-"));
	const settings = path.join(home, ".claude", "settings.json");
	const mine = { command: "mine" };
	writeJson(settings, { mcpServers: { target: mine } });
	syncMcp({ homeDir: home, repoDir: repoRoot() });
	assert.deepEqual(readJson(settings).mcpServers.target, mine);

	writeJson(settings, { mcpServers: { target: { managedBy: "target" }, keep: { command: "k" } } });
	syncMcp({ homeDir: home, repoDir: repoRoot() });
	assert.equal(readJson(settings).mcpServers.target, undefined);

	writeJson(settings, { mcpServers: { target: { managedBy: "target" }, keep: { command: "k" } } });
	syncMcp({ homeDir: home, repoDir: repoRoot(), remove: true });
	assert.equal(readJson(settings).mcpServers.target, undefined);
	assert.ok(readJson(settings).mcpServers.keep);
	assert.equal(readJson(path.join(home, ".claude.json")).mcpServers.target, undefined);
});

test("syncMcp tells claude-desktop users to restart it", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-desktop-"));
	const desktop: Record<string, string> = {
		linux: path.join(home, ".config/Claude/claude_desktop_config.json"),
		darwin: path.join(home, "Library/Application Support/Claude/claude_desktop_config.json"),
		win32: path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Claude/claude_desktop_config.json"),
	};
	const file = desktop[process.platform];
	if (!file) return;
	writeJson(file, { mcpServers: {} });
	const a = syncMcp({ homeDir: home, repoDir: repoRoot() }).find((x) => x.harness === "claude-desktop");
	assert.equal(a?.action, "synced");
	assert.equal(a?.detail, "restart Claude Desktop to load it");
});

test("syncMcp writes claude-code to .claude.json and never creates .claude/settings.json", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-dest-"));
	const actions = syncMcp({ homeDir: home, repoDir: repoRoot() });
	const a = actions.find((x) => x.harness === "claude-code" && x.action === "synced");
	assert.equal(a?.path, path.join(home, ".claude.json"));
	assert.ok(readJson(path.join(home, ".claude.json")).mcpServers.target);
	assert.equal(fs.existsSync(path.join(home, ".claude", "settings.json")), false);
});

test("syncMcp reports failed when the written entry does not read back", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-verify-"));
	const dest = path.join(home, ".claude.json");
	const realRead = fsDefault.readFileSync;
	// Simulate a destination that silently loses our entry after the write.
	(fsDefault as any).readFileSync = (file: any, ...rest: any[]) => {
		const out = (realRead as any)(file, ...rest);
		if (file === dest && typeof out === "string" && out.includes('"managedBy"')) {
			const doc = JSON.parse(out);
			delete doc.mcpServers.target;
			return JSON.stringify(doc);
		}
		return out;
	};
	syncBuiltinESMExports();
	try {
		const actions = syncMcp({ homeDir: home, repoDir: repoRoot() });
		const a = actions.find((x) => x.harness === "claude-code");
		assert.equal(a?.action, "failed");
		assert.equal(a?.detail, "verify_mismatch");
	} finally {
		(fsDefault as any).readFileSync = realRead;
		syncBuiltinESMExports();
	}
});

test("claude mcp list shows the synced target server as Connected", { skip: realClaude ? false : "claude binary not installed" }, () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-sync-claude-cli-"));
	syncMcp({ homeDir: home, repoDir: repoRoot() });
	const out = cp.spawnSync(realClaude as string, ["mcp", "list"], {
		env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config") },
		cwd: home,
		encoding: "utf8",
		timeout: 90_000,
	});
	const text = `${out.stdout}${out.stderr}`;
	assert.match(text, /target:/);
	assert.match(text, /Connected/);
});

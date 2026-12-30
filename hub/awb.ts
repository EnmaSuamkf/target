/**
 * Bridge to the local agent-webhook-bridge install: the hub creates hooks by
 * writing awb's hooks.json directly — the broker re-reads that file on every
 * request, so a hook registered here is live immediately, no restart. Same
 * file format `awb add` writes (agent-webhook-bridge/broker/config.ts); the
 * hub only ever adds "trigger" hooks with the fields the mesh needs.
 *
 * This only works while hub and broker share a machine (phase 1). Remote
 * nodes in phase 2 will register their own hooks and use the "existing hook"
 * path instead.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cp from "node:child_process";
import { normalizeEffort } from "./effort.ts";
import { classifyToken, copilotTokenStatus, resolveCopilotToken, type CopilotTokenStatus } from "./copilot-token.ts";
import { registerSecret } from "./redact.ts";

interface AwbConfig {
	host: string;
	port: number;
	maxBodyBytes: number;
	publicBaseUrl: string | null;
	hooks: Record<string, Record<string, unknown>>;
}

// Mirrors awb's own defaults so a machine where the broker has never saved
// its config yet still gets a valid hooks.json.
const AWB_DEFAULTS: Omit<AwbConfig, "hooks"> = {
	host: "127.0.0.1",
	port: 8890,
	maxBodyBytes: 1024 * 1024,
	publicBaseUrl: null,
};

/**
 * awb's home directory (`~/.agent-webhook-bridge`, or `AWB_HOME`). Exported
 * because progress.ts reads the run logs and free-code session files awb keeps
 * under it to tell whether a step's agent is still doing anything.
 */
export function awbDir(): string {
	return process.env.AWB_HOME ?? path.join(os.homedir(), ".agent-webhook-bridge");
}

function awbConfigFile(): string {
	return path.join(awbDir(), "hooks.json");
}

/** Reads and parses hooks.json; `ok` is false when it is missing or invalid and `cfg` holds the defaults alone. */
function parseAwbConfig(): { cfg: AwbConfig; ok: boolean } {
	let fileCfg: Partial<AwbConfig> = {};
	let ok = false;
	try {
		fileCfg = JSON.parse(_awbConfigImpl.readFile(awbConfigFile())) as Partial<AwbConfig>;
		ok = true;
	} catch {
		// Missing/invalid config file → fall back to defaults.
	}
	return { cfg: { ...AWB_DEFAULTS, ...fileCfg, hooks: { ...(fileCfg.hooks ?? {}) } }, ok };
}

/**
 * A fresh copy of awb's config, for the callers that change it and write it
 * back: the object is theirs to mutate. Callers that only look something up use
 * `readAwbConfig`.
 */
function loadAwbConfig(): AwbConfig {
	return parseAwbConfig().cfg;
}

/** Seams for tests: how hooks.json is read (counted there) and the clock behind `AWB_CONFIG_SETTLE_MS`. */
export const _awbConfigImpl = {
	readFile: (file: string): string => fs.readFileSync(file, "utf8"),
	now: (): number => Date.now(),
};

/**
 * How long hooks.json must have been left alone before a parse of it is kept.
 * Two writes within one tick of the filesystem clock can leave the same mtime
 * and size, so a parse taken right after a write could go stale unnoticed.
 */
const AWB_CONFIG_SETTLE_MS = 100;

let awbConfigCache: { file: string; stamp: string; cfg: AwbConfig } | null = null;

/**
 * awb's config for looking things up, parsed again only when hooks.json changed.
 *
 * `GET /api/workflows` asks for two lookups per workflow and the UI polls it
 * every 2s, so with hundreds of workflows (and a hooks.json of hundreds of KB)
 * a parse per lookup kept the event loop busy for seconds. The broker and
 * `awb add` write the same file, so every call still stats it: a change made by
 * anyone is seen by the next lookup.
 *
 * The object is shared between callers. Never mutate it; use `loadAwbConfig`.
 */
function readAwbConfig(): Readonly<AwbConfig> {
	const file = awbConfigFile();
	let stamp: string;
	let changedMs: number;
	try {
		// Before the read: a write landing in between leaves an older stamp here,
		// which the next call finds out of date.
		const stat = fs.statSync(file, { bigint: true });
		stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		changedMs = Number(stat.ctimeMs);
	} catch {
		awbConfigCache = null;
		return loadAwbConfig();
	}
	if (awbConfigCache?.file === file && awbConfigCache.stamp === stamp) return awbConfigCache.cfg;
	const { cfg, ok } = parseAwbConfig();
	// An unparsable file may be one caught halfway through a write: not kept.
	const settled = _awbConfigImpl.now() - changedMs > AWB_CONFIG_SETTLE_MS;
	awbConfigCache = ok && settled ? { file, stamp, cfg } : null;
	return cfg;
}

export class HookExistsError extends Error {}

export interface LocalHookInfo {
	/** false when the URL doesn't point at this machine's awb broker. */
	local: boolean;
	found?: boolean;
	name?: string;
	hasWorkdir?: boolean;
}

/**
 * Looks a hook URL up in the local awb config, so registration can warn
 * about hooks that don't exist or lack a workdir (a workdir-less hook runs
 * in whatever folder the broker was started from, which moves its Claude
 * sessions — and its project context — across broker restarts). Remote URLs
 * come back `local: false` and are never judged: phase 2 nodes manage their
 * own hooks.
 */
export function inspectLocalHook(hookUrl: string): LocalHookInfo {
	let url: URL;
	try {
		url = new URL(hookUrl);
	} catch {
		return { local: false };
	}
	const cfg = readAwbConfig();
	const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
	if (!loopback.has(url.hostname) || Number(url.port || 80) !== cfg.port) return { local: false };
	const parts = url.pathname.split("/").filter(Boolean);
	if (parts[0] !== "hook" || !parts[1]) return { local: false };
	const name = decodeURIComponent(parts[1]);
	const hook = cfg.hooks[name];
	if (!hook) return { local: true, found: false, name };
	return { local: true, found: true, name, hasWorkdir: typeof hook.workdir === "string" && hook.workdir !== "" };
}

/** The docker half of a hook's `sandbox` block, as awb's broker/config.ts writes it. */
export interface HookSandbox {
	kind: "docker";
	image: string;
	/** Extra host paths the hook bind-mounts on top of the workdir and the harness state. */
	mounts?: string[];
	/**
	 * Variable NAMES forwarded into the container, as `hookRuntime` reads them
	 * back (hooks.json may hold `NAME=value` entries, but the value never leaves
	 * that file: see `ensureHookTokenEnv`).
	 */
	env?: string[];
}

export interface HookRuntime {
	/** Harness the hook spawns, from its `consumers` list (`spawn:claude` → "claude"). */
	harness: string | null;
	/** Directory the harness runs in — where its sessions can be resumed from. */
	workdir: string | null;
	/**
	 * The hook's containment: null when its agent runs straight on the host
	 * (every hook written before the sandbox choice existed, and every
	 * `sandbox: "host"` one since). Orthogonal to `harness` — the harness says
	 * WHICH CLI runs, this says WHERE.
	 */
	sandbox: HookSandbox | null;
	/**
	 * Permission mode the hook spawns its runs with, or null when it doesn't set
	 * one (awb's own default applies). Read back so a workflow can be recreated
	 * with the permissions it was created with — see `cloneWorkflow`
	 * (workflow.ts), which has no other record of them: the hub stores the choice
	 * in the hook, never on the workflow row.
	 */
	permissionMode: PublishablePermissionMode | null;
	/**
	 * Model id the hook spawns its runs with, or null when it doesn't set one
	 * (the CLI's own default applies). Stored on the hook like `permissionMode`.
	 */
	model: string | null;
	/**
	 * Reasoning effort the hook spawns its runs with (one of the runner's levels,
	 * effort.ts), or null when it doesn't set one (the CLI's own default). Stored
	 * on the hook next to `model`; the bridge turns it into the CLI's flag (E1).
	 */
	effort: string | null;
}

/**
 * How the hook runs its jobs. Only answerable for hooks on this machine's
 * broker; remote hooks (phase 2) come back all-null. The workdir is a local
 * path, which is fine to expose while the hub is local-only.
 */
export function hookRuntime(hookUrl: string): HookRuntime {
	const info = inspectLocalHook(hookUrl);
	if (!info.local || !info.found || !info.name) {
		return { harness: null, workdir: null, sandbox: null, permissionMode: null, model: null, effort: null };
	}
	const hook = readAwbConfig().hooks[info.name];
	const consumers = Array.isArray(hook?.consumers) ? (hook.consumers as unknown[]) : [];
	let harness: string | null = null;
	for (const consumer of consumers) {
		if (typeof consumer === "string" && consumer.startsWith("spawn:")) {
			harness = consumer.slice("spawn:".length);
			break;
		}
	}
	const workdir = typeof hook?.workdir === "string" && hook.workdir !== "" ? hook.workdir : null;
	const block = hook?.sandbox as { kind?: unknown; image?: unknown; mounts?: unknown; env?: unknown } | undefined;
	// Names only: a `NAME=value` entry (the copilot token, see
	// `ensureHookTokenEnv`) is cut at the first `=`, so no value read back from
	// hooks.json can leave through the API.
	const envNames = Array.isArray(block?.env)
		? [
				...new Set(
					(block.env as unknown[])
						.filter((e): e is string => typeof e === "string")
						.map((e) => e.split("=")[0]!)
						.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
				),
			]
		: [];
	const sandbox =
		block?.kind === "docker" && typeof block.image === "string" && block.image !== ""
			? {
					kind: "docker" as const,
					image: block.image,
					mounts: Array.isArray(block.mounts) ? block.mounts.filter((m) => typeof m === "string") : [],
					...(envNames.length > 0 ? { env: envNames } : {}),
				}
			: null;
	// Only the modes the hub is allowed to publish come back as themselves; a
	// hook carrying anything else reads as "not set", so a clone of it falls back
	// to the default rather than replaying a mode this hub would refuse to create.
	const mode = hook?.permissionMode;
	const permissionMode =
		typeof mode === "string" && PUBLISHABLE_PERMISSION_MODES.includes(mode as PublishablePermissionMode)
			? (mode as PublishablePermissionMode)
			: null;
	const storedModel = hook?.model;
	const model = typeof storedModel === "string" && storedModel !== "" ? storedModel : null;
	// Read back as written: a hook from before efforts existed has none (null).
	// A value the runner does not take is still reported, as the model is; the
	// bridge drops it at spawn time and says so in the run log.
	const effort = normalizeEffort(hook?.effort);
	return { harness, workdir, sandbox, permissionMode, model, effort };
}

/**
 * POSIX single-quoting, escaping an embedded `'` as `'\''` — shared by every
 * caller that drops a DB-derived value (workdir, sessionId) into a shell
 * command. Those values aren't attacker input here, but the hub now actually
 * executes this string (terminal.ts spawns it in a real shell), not just
 * displays it, so it's quoted as if it might be.
 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell command that reopens a harness session in a terminal, keyed by the
 * harness name `hookRuntime` reports. awb ships the `spawn:claude`,
 * `spawn:free-code`, `spawn:cursor`, and `spawn:copilot` adapters
 * (broker/dispatch.ts); their resume mechanics differ — claude resumes by
 * session uuid, free-code by the session's .jsonl path (`--session <path>`),
 * cursor by chat uuid with `--workspace <cwd>`, copilot by bare uuid
 * (`--resume=<id>`) — but all reopen the exact conversation the workflow's
 * steps have been chaining.
 */
const HARNESS_RESUME_COMMANDS: Record<string, (sessionId: string, workdir: string | null) => string | null> = {
	claude: (sessionId) => `claude --resume ${shellQuote(sessionId)}`,
	// `--no-rag-server` skips the auto-start of the local Python RAG server
	// (free-code-rag on :8085). In the docker resume image that server is not
	// installed, so without this flag free-code blocks up to 90s waiting for
	// it ("RAG: server did not become ready … within 90s") and the reopened
	// conversation only paints after that delay — i.e. an apparently empty
	// terminal. The RAG server is not used by these workflow sessions, so
	// disabling it loses nothing and makes the conversation appear at once.
	// Like the steps (awb's adapter also passes just `--no-rag-server`), the
	// reopened terminal loads the full extension set — the same toolset the
	// operator would get running free-code by hand in that directory.
	"free-code": (sessionId) => `free-code --session ${shellQuote(sessionId)} --no-rag-server`,
	// Cursor sessions are scoped to `--workspace`, so reopening one without the
	// workflow's workdir would start in the wrong workspace and lose history.
		cursor: (sessionId, workdir) =>
		workdir
			? `agent --resume ${shellQuote(sessionId)} --trust --approve-mcps --workspace ${shellQuote(workdir)}`
			: null,
	codex: (sessionId) => `codex resume ${shellQuote(sessionId)}`,
	// A copilot session is looked up by its bare uuid under `~/.copilot` and
	// keeps the cwd it was created in, so — unlike cursor — the workdir is not
	// needed on the command line. `--resume=<id>` (with `=`) is the form the
	// awb adapter uses; a space-separated value is read as a session name.
	copilot: (sessionId) => `copilot --resume=${shellQuote(sessionId)}`,
};

/**
 * Resource caps and mount list mirroring awb's
 * `adapters/spawn-runner/sandbox.ts`, the same way `AWB_DEFAULTS` above
 * mirrors awb's config defaults. The hub can't import from the broker's tree
 * (they're separate installs), and this only has to agree with it well enough
 * that the terminal the operator opens lands in the SAME container shape the
 * steps ran in — above all the identical `-v`/`-w` paths, without which the
 * resumed session simply isn't there.
 */
const SANDBOX_LIMITS = { memory: "4g", cpus: "2", pidsLimit: 512 } as const;

function existingPaths(paths: string[]): string[] {
	return paths.filter((p) => {
		try {
			return fs.existsSync(p);
		} catch {
			return false;
		}
	});
}

/**
 * Host paths holding a harness's own state, mirroring awb's
 * `harnessStateMounts()` in `adapters/spawn-runner/sandbox.ts`. Each is mounted
 * at its own absolute path, so the session the steps built is the same session
 * this terminal reopens:
 *
 *  - `~/.claude` — Claude Code's config, credentials and `projects/<slug>/`
 *    transcripts.
 *  - `~/.claude.json` — Claude Code's top-level config file.
 *  - `~/.free-code` — free-code's config, credentials, models and profiles.
 *    Not optional: `runMigrations()` runs on every start and `mkdir`s
 *    `agent/themes/bundled` under `$HOME` before anything else, so without this
 *    mount "Open conversation" on a free-code docker workflow dies with
 *    `EACCES … mkdir '$HOME/.free-code/agent/themes/bundled'` instead of
 *    opening. `$HOME` itself is deliberately never mounted (that would hand the
 *    container the operator's whole home), and the `$HOME` docker synthesises
 *    to hold these mounts is root-owned, so every directory the harness writes
 *    to has to be named here.
 *  - `~/.cursor` — Cursor Agent's config, chat databases and MCP settings.
 *    Sessions resume by uuid scoped to `--workspace`, so the chats tree must
 *    be visible at the same absolute path inside the container.
 *  - `~/.config/cursor` — Cursor Agent CLI OAuth tokens (`auth.json`). Unlike
 *    Claude's credentials (under `~/.claude`), the CLI stores login state here;
 *    mounting only `~/.cursor` leaves docker runs failing with "Authentication
 *    required" even when the operator is logged in on the host.
 *  - `~/.copilot` — Copilot CLI's session-state (`session-state/<uuid>/` with
 *    `events.jsonl`), logs, config and session store. A resumed session is
 *    looked up by id under this tree, so it has to be the same absolute path
 *    inside the container; read-write.
 *  - `~/.cache/copilot` — the CLI extracts a ~185 MB bundled package here on
 *    every start; mounting it avoids re-extracting on each run. Optional for
 *    correctness (the CLI recreates it) but cheap to share.
 *  - `<awbDir>/sessions` — free-code resumes by absolute `.jsonl` path, so that
 *    path has to resolve inside the container too. Only the sessions
 *    subdirectory: the awb dir itself holds `hooks.json`, i.e. every hook's
 *    shared secret.
 *
 * Not conditioned on the workflow's harness, for the same reason awb doesn't
 * condition it: one symmetric list beats a half-measure per runner.
 *
 * Paths missing on the host are skipped — bind-mounting a missing source makes
 * docker create a root-owned directory in its place, which is worse than not
 * mounting it.
 */
function harnessStateMounts(): string[] {
	return existingPaths([
		path.join(os.homedir(), ".claude"),
		path.join(os.homedir(), ".claude.json"),
		path.join(os.homedir(), ".free-code"),
		path.join(os.homedir(), ".cursor"),
		path.join(os.homedir(), ".config", "cursor"),
		path.join(os.homedir(), ".copilot"),
		path.join(os.homedir(), ".cache", "copilot"),
		path.join(awbDir(), "sessions"),
	]);
}

/**
 * Extra environment a harness's resumed session needs, keyed by harness name.
 * Set by the terminal that runs the resume (terminal.ts sets them in the
 * shell/script it spawns; a docker resume gets them as `-e` flags, baked into
 * the command by `harnessResumeCommand`).
 */
const HARNESS_RESUME_ENV: Record<string, Record<string, string>> = {
	codex: process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {},
	// free-code's profile-manager extension reads this at startup and applies
	// the named profile instead of opening its blocking "Select session
	// profile" picker — without it the reopened terminal would stop on that
	// prompt before the conversation paints.
	"free-code": { FREE_CODE_STARTUP_PROFILE: "default" },
	// Stops the CLI self-updating (and re-extracting its bundle) when the
	// operator reopens a session, the same thing the awb adapter pins for steps.
	copilot: { COPILOT_AUTO_UPDATE: "false" },
};

/**
 * Variables (by NAME) a docker hook of each runner needs. Copilot CLI inside a
 * container cannot use the host's keyring login (spike, section 1), so
 * The hub resolves a GitHub token itself (copilot-token.ts) and writes
 * `NAME=value` into the hook's sandbox env. Awb re-reads it on every request
 * and hands the value to the Docker client through its environment, never the
 * command line.
 */
export const SANDBOX_TOKEN_ENV: Partial<Record<PublishableRunner, string[]>> = {
	claude: ["GH_TOKEN"],
	"free-code": ["GH_TOKEN"],
	cursor: ["GH_TOKEN"],
	copilot: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN"],
};

/** The token variables `runner` needs in a docker sandbox ([] for the runners that authenticate through mounts). */
export function sandboxTokenEnv(runner: string | null): string[] {
	return (runner && SANDBOX_TOKEN_ENV[runner as PublishableRunner]) || [];
}

/** The two ways an operator can give a copilot docker workflow a token; the UI offers both. */
export const COPILOT_TOKEN_ACTIONS = ["gh-login", "paste-token"] as const;

/** Why a copilot+docker workflow can't authenticate, in the shape of the 400 body (the status carries no token). */
export interface SandboxTokenProblem {
	error: "copilot_token_required";
	message: string;
	actions: readonly string[];
	status: CopilotTokenStatus;
}

/**
 * The structured reason a copilot+docker workflow can't authenticate, or null
 * when it can (other runner/sandbox, or a usable token resolves). A classic
 * `ghp_` token counts as unusable and gets its own message. Never carries a
 * token: only `copilotTokenStatus()`'s non-secret facts.
 */
export function sandboxTokenProblem(
	runner: string | null | undefined,
	sandbox: string | null | undefined,
): SandboxTokenProblem | null {
	// Only copilot cannot run without a token; the others just lose authenticated GitHub access.
	if (sandbox !== "docker" || runner !== "copilot") return null;
	const status = copilotTokenStatus();
	if (status.usable) return null;
	const fix =
		"Sign in with the GitHub CLI (`gh auth login` in a terminal), or paste a token in Settings (PUT /api/settings/copilot-token), then try again.";
	const message =
		status.available && status.tokenType === "classic"
			? `runner '${runner}' in a docker sandbox needs a GitHub token, but the one found (${status.source === "env" ? status.envName : status.source}) is a classic personal access token (ghp_...), which Copilot CLI does not support. ${fix} A fine-grained token with the "Copilot Requests" permission works.`
			: `runner '${runner}' in a docker sandbox authenticates with a GitHub token (the host's keyring login is not available inside the container), but none was found in the hub's environment (COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN), in Settings or from \`gh auth token\`. ${fix}`;
	return { error: "copilot_token_required", message, actions: COPILOT_TOKEN_ACTIONS, status };
}

/** `sandboxTokenProblem`'s message alone, or null (kept for callers that only need the text). */
export function missingSandboxToken(runner: string | null | undefined, sandbox: string | null | undefined): string | null {
	return sandboxTokenProblem(runner, sandbox)?.message ?? null;
}

/**
 * The sandbox `env` entries a new `runner` hook gets: `NAME=value` when a
 * usable token resolves, otherwise just `NAME` (forward the broker's own).
 */
function sandboxEnvEntries(runner: string): string[] {
	const resolved = resolveCopilotToken();
	const usable = resolved !== null && (runner !== "copilot" || classifyToken(resolved.token) !== "classic");
	return sandboxTokenEnv(runner).map((name) => (usable ? `${name}=${resolved.token}` : name));
}

/** The resume-time environment for `harness` ({} when it needs none). */
export function harnessResumeEnv(harness: string | null): Record<string, string> {
	return (harness && HARNESS_RESUME_ENV[harness]) || {};
}

/**
 * Secret variables a docker resume of `harness` needs in the terminal's own
 * environment (never on a command line): the copilot token, as the hub
 * resolves it now. Empty value = none found (terminal.ts prints a hint). {}
 * for the host sandbox and for runners that don't need one.
 */
export function harnessResumeSecretEnv(harness: string | null, sandbox: HookSandbox | null): Record<string, string> {
	if (!sandbox) return {};
	const names = sandboxTokenEnv(harness);
	if (names.length === 0) return {};
	const resolved = resolveCopilotToken();
	const token = resolved && classifyToken(resolved.token) !== "classic" ? resolved.token : "";
	return Object.fromEntries(names.map((name) => [name, token]));
}

function dockerSocketGroupIds(mounts: string[]): number[] {
	const groups = new Set<number>();
	for (const mount of mounts) {
		try {
			const stat = fs.statSync(mount);
			if (stat.isSocket()) groups.add(stat.gid);
		} catch {
			// Invalid mounts are reported by Docker when the resume command runs.
		}
	}
	if (mounts.some((mount) => path.basename(mount) === "docker.sock")) {
		const configured = Number.parseInt(process.env.DOCKER_SOCKET_GID ?? "", 10);
		if (Number.isInteger(configured) && configured >= 0) groups.add(configured);
	}
	return [...groups];
}

// Docker resumes run as the host UID but their synthetic HOME directory is
// not writable. Keep Git's credential-helper configuration inside the
// container so `gh auth setup-git` can configure HTTPS pushes without
// modifying the host user's ~/.gitconfig.
const DOCKER_GIT_CONFIG_GLOBAL = "/tmp/target-gitconfig";

/**
 * `docker run …` up to and including the image, for an interactive resume in
 * a real terminal (hence `-it`, which the broker's own headless runs don't
 * use). Every path is mounted at its own absolute path — that identity is the
 * whole reason the session the steps built is findable from in here.
 */
function dockerResumePrefix(
	sandbox: HookSandbox,
	workdir: string,
	env: Record<string, string> = {},
	forwardEnv: string[] = [],
): string {
	const mounts = [workdir, ...harnessStateMounts(), ...existingPaths(sandbox.mounts ?? [])];
	const socketGroups = dockerSocketGroupIds(mounts);
	const parts = [
		"docker run --rm -it",
		`--user ${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
		`--memory ${SANDBOX_LIMITS.memory}`,
		`--cpus ${SANDBOX_LIMITS.cpus}`,
		`--pids-limit ${SANDBOX_LIMITS.pidsLimit}`,
		"--add-host host.docker.internal:host-gateway",
		...socketGroups.map((gid) => `--group-add ${gid}`),
		...mounts.map((m) => `-v ${shellQuote(`${m}:${m}`)}`),
		`-e ${shellQuote(`HOME=${os.homedir()}`)}`,
		`-e ${shellQuote(`GIT_CONFIG_GLOBAL=${DOCKER_GIT_CONFIG_GLOBAL}`)}`,
		// Git reads this helper from its environment, so HTTPS push/pull works
		// even when the synthetic HOME cannot create a .gitconfig. The helper
		// obtains the token from GH_TOKEN without putting the token in argv.
		"-e GIT_CONFIG_COUNT=1",
		"-e GIT_CONFIG_KEY_0=credential.helper",
		"-e 'GIT_CONFIG_VALUE_0=!gh auth git-credential'",
		...Object.entries(env).map(([k, v]) => `-e ${shellQuote(`${k}=${v}`)}`),
		// By name only (no `=value`): docker reads it from the terminal shell's
		// environment, so the secret never lands on a command line.
		...forwardEnv.map((name) => `-e ${name}`),
		`-w ${shellQuote(workdir)}`,
		shellQuote(sandbox.image),
	];
	return parts.join(" ");
}

/**
 * The command to resume `sessionId` under `harness`, or null when either is
 * unknown — callers must hide the offer rather than show a command that would
 * fail (or resume the wrong conversation) if pasted or run.
 *
 * A workflow whose steps ran in a container gets the containerised form of
 * the same command: running the bare `claude --resume <id>` on the host would
 * appear to work while reaching a different install with a different
 * toolchain, so the sandbox is carried through instead. That needs the
 * workdir (it's the mount and the `-w`), so a docker hook with no resolvable
 * workdir answers null rather than a command that would start the wrong
 * conversation.
 */
export function harnessResumeCommand(
	harness: string | null,
	sessionId: string | null,
	sandbox: HookSandbox | null = null,
	workdir: string | null = null,
): string | null {
	if (!harness || !sessionId) return null;
	const command = HARNESS_RESUME_COMMANDS[harness]?.(sessionId, workdir);
	if (!command) return null;
	if (!sandbox) return command;
	if (!workdir) return null;
	// The union of what the hook forwards and what the runner needs. A token
	// variable is always forwarded by name (the terminal gets its value through
	// `harnessResumeSecretEnv`, or prints a hint); any other one only when set
	// here, so it doesn't yield a bare `-e`.
	if (harness === "codex") {
		const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
		sandbox = { ...sandbox, mounts: [...(sandbox.mounts ?? []), home] };
	}
	const tokenNames = sandboxTokenEnv(harness);
	const forward = [...new Set([...(sandbox.env ?? []), ...tokenNames])].filter(
		(name) => tokenNames.includes(name) || process.env[name],
	);
	return `${dockerResumePrefix(sandbox, workdir, harnessResumeEnv(harness), forward)} ${command}`;
}

/**
 * Permission modes the hub is willing to write into a hook — the full awb
 * list. `bypassPermissions` lets anyone who can submit a job run arbitrary
 * Bash on the operator's machine, so the publish endpoint only accepts it
 * together with an explicit `acceptBypassRisk: true` (the UI asks for a
 * confirmation before sending it) — never a silent default.
 */
export const PUBLISHABLE_PERMISSION_MODES = ["acceptEdits", "auto", "manual", "dontAsk", "plan", "bypassPermissions"] as const;
export type PublishablePermissionMode = (typeof PUBLISHABLE_PERMISSION_MODES)[number];

/**
 * Runtimes a workflow's hook can spawn. The hub writes `spawn:<runner>` into
 * the hook's `consumers` list; awb's dispatch selects the matching adapter.
 * Both share the same hook protocol (secret, `callbackUrl`, `sessionId`), so
 * the hub, the runner, and the step callbacks stay runtime-agnostic — only
 * the spawned binary and the session-id shape differ (a claude uuid vs. a
 * free-code `.jsonl` path, a cursor chat uuid, a bare uuid for copilot).
 */
export const PUBLISHABLE_RUNNERS = ["claude", "free-code", "cursor", "copilot", "codex"] as const;
export type PublishableRunner = (typeof PUBLISHABLE_RUNNERS)[number];

/**
 * CLI binary each runner id maps to on PATH. The Cursor Agent CLI installs as
 * `agent`, not `cursor`, so the probe and install-check use this table rather
 * than assuming id === binary.
 */
export const RUNNER_BINARIES: Record<PublishableRunner, string> = {
	claude: "claude",
	"free-code": "free-code",
	cursor: "agent",
	copilot: "copilot",
	codex: "codex",
};

export function runnerBinary(runner: PublishableRunner): string {
	return RUNNER_BINARIES[runner] ?? runner;
}

/**
 * Which runners are actually installed on the broker's host. The hub writes
 * `spawn:<runner>` into a hook and the broker — which runs on this same
 * machine in phase 1 — later execs that binary; a runner not on PATH is
 * doomed to fail at the first step's spawn with an opaque "run failed" (the
 * real `spawn <binary> ENOENT` stays buried in the broker log). This probe is
 * what lets the create form show only the agents the operator can actually
 * run, instead of offering both unconditionally.
 *
 * Probed with `<binary> --version`, which both CLIs ship and which exits 0
 * with no side effects. The probe is asynchronous (`spawn`), and its answer is
 * cached: `availableRunners()` only reads the last answer and never shells
 * out, so a slow CLI can't stall the event loop under an HTTP request or a
 * sync heartbeat. `refreshAvailableRunners()` is what asks the CLIs again.
 * A missing binary surfaces as an `error` event, and a hung one is killed at
 * the timeout — both read as "not installed", the safe default for something
 * that can't answer `--version`.
 */
// Indirection so tests can force a runner to read as uninstalled without
// uninstalling a real CLI — both are installed on the dev/CI box, so the
// host install-check in POST /api/workflows (which calls `availableRunners`)
// can only be exercised against an uninstalled runner by swapping this. Same
// seam shape terminal.ts uses for its spawn.
//
// `spawn` is the seam for every async command in here: the availability probes
// (`refreshAvailableRunners`, `refreshDockerAvailable`) and the on-demand
// `docker build` of a missing sandbox image (`ensureSandboxImage`), which takes
// minutes and must not block the hub's event loop. `spawnSync` is left only for
// `sandboxImageExists`, the one synchronous `docker` call in this file.
//
// `adapterExists` is the seam for the adapter-file guard in `availableRunners`
// (the test setup stubs it to true so the suite doesn't depend on the vendored
// awb checkout).
export const _impl = { spawnSync: cp.spawnSync, spawn: cp.spawn, adapterExists: runnerAdapterExists };

/**
 * The awb checkout the hub's broker runs from: `AWB_DIR`, else the clone under
 * `vendor/` — the same resolution scripts/start.ts uses.
 */
function awbCheckoutDir(): string {
	return process.env.AWB_DIR ?? path.join(import.meta.dirname, "..", "vendor", "agent-webhook-bridge");
}

/** Whether that checkout ships the `spawn:<runner>` adapter. */
export function runnerAdapterExists(runner: PublishableRunner): boolean {
	return fs.existsSync(path.join(awbCheckoutDir(), "adapters", "spawn-runner", `${runner}.ts`));
}

/** How long one agent CLI gets to answer `--version` before it reads as not installed. */
const RUNNER_PROBE_TIMEOUT_MS = 5000;

/** The last `refreshAvailableRunners()` answer, and when it was taken. `null` until the first one lands. */
let runnerProbe: { runners: { id: PublishableRunner; installed: boolean }[]; at: number } | null = null;
let runnerRefresh: Promise<{ id: PublishableRunner; installed: boolean }[]> | null = null;

/**
 * Runs `<bin> <args>` and resolves whether it exited 0 within `timeoutMs`.
 * Never rejects: a missing binary (an `error` event, ENOENT), a non-zero exit,
 * and a hung process killed at the timeout all resolve `false`, the same
 * "can't answer → unavailable" default the synchronous probes had.
 */
function probeCommand(bin: string, args: string[], timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(ok);
		};
		let child: cp.ChildProcess;
		try {
			child = _impl.spawn(bin, args, { stdio: "ignore" });
		} catch {
			finish(false);
			return;
		}
		timer = setTimeout(() => {
			child.kill();
			finish(false);
		}, timeoutMs);
		// Only the exit status matters. On a busy hub, waiting for stdio
		// to close can let the timeout win after a successful exit.
		child.on("error", () => finish(false));
		child.on("exit", (code) => finish(code === 0));
	});
}

/**
 * Asks each agent CLI whether it's installed and stores the answer. A second
 * caller while a refresh is still running gets that same in-flight promise
 * back (single-flight), so overlapping requests and the refresh timer never
 * start a second set of probes.
 */
export function refreshAvailableRunners(): Promise<{ id: PublishableRunner; installed: boolean }[]> {
	if (runnerRefresh) return runnerRefresh;
	runnerRefresh = (async () => {
		const runners = await Promise.all(
			PUBLISHABLE_RUNNERS.map(async (id) => {
				// A broker without the adapter doesn't reject `spawn:<runner>`: it stores
				// the event and the step hangs until its timeout. An outdated awb checkout
				// must therefore read as "not installed" even when the CLI is on PATH.
				if (!_impl.adapterExists(id)) return { id, installed: false };
				const installed = await probeCommand(runnerBinary(id), ["--version"], RUNNER_PROBE_TIMEOUT_MS);
				return { id, installed };
			}),
		);
		runnerProbe = { runners, at: Date.now() };
		return runners;
	})().finally(() => {
		runnerRefresh = null;
	});
	return runnerRefresh;
}

/**
 * Which runners the last refresh found installed. Synchronous and cache-only:
 * it never spawns, so the route handler and the sync payload can call it
 * inline. Before the first refresh every runner reads as not installed — the
 * same default an unanswered probe gets.
 */
export function availableRunners(): { id: PublishableRunner; installed: boolean }[] {
	if (runnerProbe) return runnerProbe.runners.map((runner) => ({ ...runner }));
	return PUBLISHABLE_RUNNERS.map((id) => ({ id, installed: false }));
}

/** The create-time probes in flight, one per runner, so two creates racing on the same CLI share a probe. */
const runnerChecks = new Map<PublishableRunner, Promise<boolean>>();

/**
 * Whether `runner` can run on this host, for the create route's host check.
 * The cache answers when it says installed. Otherwise (no entry, or not
 * installed) that one CLI is probed now, so an install since the last refresh
 * is accepted without waiting a minute, and the other runners are never
 * probed. The answer also replaces that runner's entry in the cache, so the
 * create form stops offering it as missing.
 */
export function runnerInstalledNow(runner: PublishableRunner): Promise<boolean> {
	if (runnerProbe?.runners.find((r) => r.id === runner)?.installed) return Promise.resolve(true);
	const running = runnerChecks.get(runner);
	if (running) return running;
	const check = (async () => {
		if (!_impl.adapterExists(runner)) return false;
		const installed = await probeCommand(runnerBinary(runner), ["--version"], RUNNER_PROBE_TIMEOUT_MS);
		if (runnerProbe) {
			runnerProbe.runners = runnerProbe.runners.map((r) => (r.id === runner ? { id: runner, installed } : r));
		}
		return installed;
	})().finally(() => {
		runnerChecks.delete(runner);
	});
	runnerChecks.set(runner, check);
	return check;
}

/**
 * Where a workflow's agent runs. Deliberately orthogonal to the runner: the
 * runner picks WHICH CLI a step spawns, the sandbox picks WHERE it spawns, so
 * both runners get containment from the same awb code path.
 *
 * `host` is the default and is exactly today's behaviour — the CLI runs as
 * the operator, on the operator's filesystem, which is why
 * `bypassPermissions` currently means "anything you can do". `docker` runs
 * the same invocation inside `docker run --rm`, with the workflow's workdir
 * and the harness's own state bind-mounted at their real paths (the broker
 * stays on the host; see awb's adapters/spawn-runner/sandbox.ts).
 */
export const PUBLISHABLE_SANDBOXES = ["host", "docker"] as const;
export type PublishableSandbox = (typeof PUBLISHABLE_SANDBOXES)[number];

/**
 * Image used when a workflow asks for `sandbox: "docker"` without naming one.
 * The image is a per-hook field on purpose — a Python repo and a Node repo
 * want different toolchains — this is only the fallback, built from the
 * Dockerfiles at the root of this repo.
 *
 * The fallback is per RUNNER, not global, because the broker passes the
 * runner's binary as the container command (`docker run … <image> free-code
 * …`): an image that doesn't ship that binary can't exec it, and the step
 * dies with `exit 127` before an agent ever exists. `Dockerfile` only ships
 * `claude`, so a free-code workflow has to default to the derived image from
 * `Dockerfile.free-code` — otherwise picking "free-code" + "docker" without
 * also typing an image name is a guaranteed failure.
 */
export const DEFAULT_SANDBOX_IMAGES: Record<PublishableRunner, string> = {
	claude: "target-agent:latest",
	"free-code": "target-agent-freecode:latest",
	cursor: "target-agent-cursor:latest",
	copilot: "target-agent-copilot:latest",
	codex: "target-agent-codex:latest",
};

/** Back-compat alias for the claude default; prefer `defaultSandboxImage(runner)`. */
export const DEFAULT_SANDBOX_IMAGE = DEFAULT_SANDBOX_IMAGES.claude;

/** The image a docker workflow gets when it doesn't name one, given its runner. */
export function defaultSandboxImage(runner: PublishableRunner = "claude"): string {
	return DEFAULT_SANDBOX_IMAGES[runner] ?? DEFAULT_SANDBOX_IMAGES.claude;
}

/**
 * How long a docker probe answer is reused. Docker availability is not static
 * — the operator can start Docker Desktop, or the daemon can die, while the
 * hub keeps running — so the answer expires instead of being resolved once at
 * boot. A minute is long enough that the image path and the refresh timer
 * don't run `docker info` on every call, and short enough that starting the
 * daemon shows up without restarting the hub.
 */
const DOCKER_PROBE_TTL_MS = 60_000;
/** How long `docker info` gets. Longer than the runners': it talks to the daemon over its socket, and on a cold Docker Desktop that round-trip is not instant. */
const DOCKER_PROBE_TIMEOUT_MS = 10_000;

let dockerProbe: { available: boolean; at: number } | null = null;
let dockerRefresh: Promise<boolean> | null = null;

/**
 * Forgets the cached probe, so `dockerAvailable()` reads unavailable until the
 * next `refreshDockerAvailable()`. Exported for the tests that swap the spawn
 * seam — a cached answer from an earlier test would otherwise outlive the seam
 * it was measured through.
 */
export function clearDockerProbe(): void {
	dockerProbe = null;
}

/**
 * Asks docker whether this host can actually run a `sandbox: "docker"` workflow,
 * and stores the answer.
 *
 * Probed with `docker info`, not `docker --version`: the binary being on PATH
 * proves nothing, since a `docker run` against a stopped daemon fails just as
 * hard as a missing docker (`Cannot connect to the Docker daemon`). `info` is
 * the cheapest command that only succeeds when the CLI can reach a daemon, so
 * it answers the question the create form is really asking.
 *
 * An answer younger than `DOCKER_PROBE_TTL_MS` is reused unless `force` is set,
 * so callers can ask on every request without re-running `docker info`. Like the
 * runner refresh, a call during an in-flight probe gets that same promise.
 */
export function refreshDockerAvailable(force = false): Promise<boolean> {
	if (dockerRefresh) return dockerRefresh;
	if (!force && dockerProbe && Date.now() - dockerProbe.at < DOCKER_PROBE_TTL_MS) {
		return Promise.resolve(dockerProbe.available);
	}
	dockerRefresh = probeCommand("docker", ["info", "--format", "{{.ServerVersion}}"], DOCKER_PROBE_TIMEOUT_MS)
		.then((available) => {
			dockerProbe = { available, at: Date.now() };
			return available;
		})
		.finally(() => {
			dockerRefresh = null;
		});
	return dockerRefresh;
}

/**
 * Whether docker answered `info` at the last refresh. Synchronous and cache-only
 * (see `availableRunners`). Before the first answer it reads unavailable — the
 * "can't answer → unavailable" default.
 */
export function dockerAvailable(): boolean {
	return dockerProbe?.available ?? false;
}

/**
 * When each cached answer was taken (epoch ms), or `null` before its first
 * refresh. Lets the operator-facing state show how stale the create form's
 * data is.
 */
export function probeCachedAt(): { runners: number | null; docker: number | null } {
	return { runners: runnerProbe?.at ?? null, docker: dockerProbe?.at ?? null };
}

/**
 * Whether docker can run a `sandbox: "docker"` workflow, for the create route's
 * docker check. Trusts the cache only when it says available; otherwise asks
 * docker now (single-flight, through `refreshDockerAvailable`), so a daemon
 * started since the last refresh is accepted without waiting a minute.
 */
export function dockerAvailableNow(): Promise<boolean> {
	if (dockerProbe?.available) return Promise.resolve(true);
	return refreshDockerAvailable(true);
}

/**
 * Which sandboxes this host can actually offer, shaped like
 * `availableRunners` because the create form consumes them the same way: it
 * builds its selector from what comes back, so an unavailable sandbox is never
 * offered rather than being offered and failing at the first step's spawn.
 *
 * `host` is unconditionally available — it is the hub running as itself, which
 * is what asked the question. Cache-only, like `availableRunners`.
 */
export function availableSandboxes(): { id: PublishableSandbox; available: boolean }[] {
	return PUBLISHABLE_SANDBOXES.map((id) => ({ id, available: id === "docker" ? dockerAvailable() : true }));
}

/**
 * The images this repo can build itself, and the Dockerfile each comes from —
 * the same two names `DEFAULT_SANDBOX_IMAGES` resolves to. Both the installer
 * (scripts/install.ts, which builds them up front) and `ensureSandboxImage`
 * below (which builds a missing one at dispatch time) read this list, so the
 * tag→Dockerfile mapping exists once.
 *
 * Order matters: the free-code image is `FROM target-agent:latest`, so the
 * base has to be built first — which is also why it names its `base`.
 */
export interface BuildableImage {
	tag: string;
	/** Path relative to the repo root — `docker build -f <dockerfile>`. */
	dockerfile: string;
	runner: PublishableRunner;
	/** The image this one is `FROM`, when that image is also ours to build. */
	base: string | null;
}

export const BUILDABLE_SANDBOX_IMAGES: BuildableImage[] = [
	{ tag: DEFAULT_SANDBOX_IMAGES.claude, dockerfile: "Dockerfile", runner: "claude", base: null },
	{
		tag: DEFAULT_SANDBOX_IMAGES["free-code"],
		dockerfile: "Dockerfile.free-code",
		runner: "free-code",
		base: DEFAULT_SANDBOX_IMAGES.claude,
	},
	{
		tag: DEFAULT_SANDBOX_IMAGES.cursor,
		dockerfile: "Dockerfile.cursor",
		runner: "cursor",
		base: DEFAULT_SANDBOX_IMAGES.claude,
	},
	{
		tag: DEFAULT_SANDBOX_IMAGES.codex,
		dockerfile: "Dockerfile.codex",
		runner: "codex",
		base: DEFAULT_SANDBOX_IMAGES.claude,
	},
	{
		tag: DEFAULT_SANDBOX_IMAGES.copilot,
		dockerfile: "Dockerfile.copilot",
		runner: "copilot",
		base: DEFAULT_SANDBOX_IMAGES.claude,
	},
];

/** The buildable spec for `image`, or null when it isn't one of ours (a registry image, or the operator's own). */
export function buildableImage(image: string): BuildableImage | null {
	return BUILDABLE_SANDBOX_IMAGES.find((spec) => spec.tag === image) ?? null;
}

/** This repo's root, from `hub/` — where the Dockerfiles and the build context live. */
const REPO_DIR = path.resolve(import.meta.dirname, "..");

/**
 * `--build-arg AGENT_UID/AGENT_GID`, so the ids baked into the image are the
 * operator's own: the broker runs the container as `--user <uid>:<gid>`, and
 * files the agent writes into the bind-mounted repo have to come back owned by
 * the operator rather than by root (or by a uid that doesn't exist in the
 * image). Empty on Windows, where node has no getuid/getgid and the
 * Dockerfiles' 1000 default is as good an answer as any.
 */
function imageBuildArgs(): string[] {
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid === undefined || gid === undefined) return [];
	return ["--build-arg", `AGENT_UID=${uid}`, "--build-arg", `AGENT_GID=${gid}`];
}

/** The exact `docker build` the installer and the on-demand build both run — one definition, so they can't drift apart. */
export function imageBuildCommand(spec: BuildableImage): { cmd: string; args: string[]; cwd: string } {
	return {
		cmd: "docker",
		args: ["build", "-t", spec.tag, "-f", spec.dockerfile, ...imageBuildArgs(), "."],
		cwd: REPO_DIR,
	};
}

/** Whether the docker daemon already has `image`. Still synchronous (`spawnSync`), and called only from the image path, never from the availability probes. Same "can't answer → no" default. */
export function sandboxImageExists(image: string): boolean {
	const result = _impl.spawnSync("docker", ["image", "inspect", image], {
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 10_000,
	});
	return result.status === 0;
}

/**
 * Hard cap on one `docker build`. Generous on purpose — the base image installs
 * from apt and npm and the free-code one clones and compiles a repo, so minutes
 * are normal — but not unbounded: the dispatch that triggered the build is
 * awaiting it, and a build wedged forever would hold a step `pending` forever.
 */
const IMAGE_BUILD_TIMEOUT_MS = 30 * 60_000;

/** In-flight builds by tag, so N steps dispatched at once trigger one build and all wait on it rather than racing N `docker build`s of the same tag. */
const buildsInFlight = new Map<string, Promise<EnsureImageResult>>();

export type EnsureImageResult = { ok: true; built: boolean } | { ok: false; error: string };

type BuildLogger = (message: string, type?: "info" | "warning" | "error") => void;

function runImageBuild(spec: BuildableImage): Promise<{ ok: boolean; output: string }> {
	const { cmd, args, cwd } = imageBuildCommand(spec);
	return new Promise((resolve) => {
		// `cwd` is this hub checkout (the Dockerfiles), not a workflow workdir.
		// The operator's image setup starts the build; a step does not choose the command.
		const child = _impl.spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: IMAGE_BUILD_TIMEOUT_MS });
		// Only the tail is kept: a full build log is megabytes of layer chatter,
		// and what has to reach the operator is the line the build died on.
		let tail = "";
		const keep = (chunk: unknown): void => {
			tail = `${tail}${String(chunk)}`.slice(-4000);
		};
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		child.on("error", (err: Error) => resolve({ ok: false, output: String(err.message ?? err) }));
		child.on("close", (code: number | null) => resolve({ ok: code === 0, output: tail }));
	});
}

function lastLines(output: string, count = 12): string {
	return output.split(/\r?\n/).filter((line) => line.trim() !== "").slice(-count).join("\n");
}

/**
 * Makes sure the image a docker step is about to run actually exists, building
 * it when it doesn't and we know how.
 *
 * This is the fix for the failure the operator actually hit: the hub writes the
 * default image NAME into the hook, but nothing ever built it, so the first
 * step died with docker's `Unable to find image 'target-agent:latest' locally`
 * / `pull access denied … may require 'docker login'` — a registry error for an
 * image that only ever exists locally. The installer now builds both images up
 * front (scripts/install.ts), and this is the runtime half of the same
 * guarantee: a machine that skipped that step, or an operator who pruned their
 * images, gets the build here instead of a dead end.
 *
 * An image that isn't one of ours is left alone: it may genuinely live in a
 * registry (`python:3.12`, a private base), where docker's own pull is exactly
 * the right behaviour and there is no Dockerfile to build from anyway. Those
 * failures are still made readable, by `explainRunError`.
 *
 * Never throws: the caller is a dispatch, and a build problem has to settle the
 * step with a message, not blow up the engine.
 */
export async function ensureSandboxImage(image: string, log: BuildLogger = () => {}): Promise<EnsureImageResult> {
	const spec = buildableImage(image);
	if (!spec) return { ok: true, built: false };
	if (sandboxImageExists(image)) return { ok: true, built: false };
	const running = buildsInFlight.get(image);
	if (running) return await running;
	const build = (async (): Promise<EnsureImageResult> => {
		// A stopped daemon answers `image inspect` exactly like a missing image, so
		// without this the operator would be told the build failed when the truth
		// is that docker isn't running — and the build's own error ("Cannot connect
		// to the Docker daemon") would be buried under a paragraph about
		// Dockerfiles. The workflow was created when docker WAS available; it can
		// be again, and the step can be retried.
		if (!(await refreshDockerAvailable())) {
			return {
				ok: false,
				error: `docker is not available on this host (no docker on PATH, or the daemon isn't running), so this workflow's containerised step can't run. Start Docker and retry the step, or recreate the workflow on the host sandbox.`,
			};
		}
		// `FROM target-agent:latest` can't be resolved from a registry either, so
		// the parent is ensured first — otherwise building the free-code image on
		// a fresh machine reproduces the very error this function exists to stop.
		if (spec.base) {
			const base = await ensureSandboxImage(spec.base, log);
			if (!base.ok) return base;
		}
		const dockerfile = path.join(REPO_DIR, spec.dockerfile);
		if (!fs.existsSync(dockerfile)) {
			return {
				ok: false,
				error: `the docker image '${spec.tag}' is not on this machine and ${dockerfile} isn't there to build it from. Name an image that exists with the workflow's image field, or run this hub from a full checkout of the repo.`,
			};
		}
		log(`docker image '${spec.tag}' is missing — building it from ${spec.dockerfile}; this takes a few minutes the first time`, "warning");
		const result = await runImageBuild(spec);
		if (!result.ok) {
			const { cmd, args, cwd } = imageBuildCommand(spec);
			return {
				ok: false,
				error:
					`could not build the docker image '${spec.tag}' from ${spec.dockerfile}, so this ${spec.runner} docker workflow has no image to run in. ` +
					`Fix the build and retry the step, or build it by hand with \`${cmd} ${args.join(" ")}\` in ${cwd}.` +
					`\n\ndocker build said:\n${lastLines(result.output) || "(no output)"}`,
			};
		}
		log(`docker image '${spec.tag}' built`);
		return { ok: true, built: true };
	})();
	buildsInFlight.set(image, build);
	try {
		return await build;
	} finally {
		buildsInFlight.delete(image);
	}
}

/**
 * Which of our images (if any) a docker failure is about. The tag is looked for
 * first, then the bare repository name, because docker names the image both
 * ways in the same breath: `Unable to find image 'target-agent:latest' locally`
 * and then `pull access denied for target-agent, repository does not exist`.
 * The repository match is bounded so `target-agent` doesn't claim a message
 * about `target-agent-freecode`.
 */
function mentionedBuildableImage(error: string): BuildableImage | null {
	const tagged = BUILDABLE_SANDBOX_IMAGES.find((spec) => error.includes(spec.tag));
	if (tagged) return tagged;
	return (
		BUILDABLE_SANDBOX_IMAGES.find((spec) => {
			const repo = (spec.tag.split(":")[0] ?? spec.tag).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			return new RegExp(`(^|[^\\w./-])${repo}([^\\w.-]|$)`).test(error);
		}) ?? null
	);
}

/**
 * Advice appended to the docker failures whose own text names no fix. The
 * broker forwards the CLI's stderr verbatim (see the result route in
 * server.ts), and docker's answer to an image it can't resolve is `Unable to
 * find image … locally` followed by `pull access denied … may require 'docker
 * login'` — which sends the operator to a registry login for something that,
 * for the default images, is only ever built locally.
 *
 * The dispatch-time build above means a default image should never get this
 * far; this is the net under it (a build that raced, an image deleted between
 * the check and the run, a hook written by hand).
 *
 * Two different fixes, so two branches. A failure naming one of OUR images
 * means the local build never ran (or was pruned): the way out is the
 * installer, or the `docker build` it runs — never a login. Any other image is
 * the operator's own, and there the registry reading is the right one, so the
 * note only says which half of it to check.
 */
export function explainRunError(error: string): string {
	if (!/pull access denied|Unable to find image|manifest unknown|manifest for .* not found/i.test(error)) return error;
	const mine = mentionedBuildableImage(error);
	if (mine) {
		const { cmd, args } = imageBuildCommand(mine);
		return `${error}\n\n'${mine.tag}' is built on this machine, never pulled from a registry, so \`docker login\` is not the fix — the build simply hasn't run here. Re-run \`npm run target:install\` (it builds the default agent images), or build it by hand: \`${cmd} ${args.join(" ")}\` from the repo root.`;
	}
	return `${error}\n\nThis workflow names an image that isn't on this machine and couldn't be pulled. Build or pull it on this host (or point the workflow at an image that exists) — the hub only builds its own default images, ${BUILDABLE_SANDBOX_IMAGES.map((spec) => spec.tag).join(" and ")}.`;
}

export interface HookOptions {
	/** Custom shared secret; autogenerated when omitted. */
	secret?: string;
	permissionMode?: PublishablePermissionMode;
	/** Model id passed to the CLI as `--model`; omitted from the hook when unset (CLI default). */
	model?: string;
	/**
	 * Reasoning effort, one of the runner's levels (validated by the caller, see
	 * effort.ts); omitted from the hook when unset or empty (CLI default).
	 */
	effort?: string | null;
	/** Which CLI the hook spawns. Defaults to `"claude"`. */
	runner?: PublishableRunner;
	/** Where that CLI runs. Defaults to `"host"`, which writes no sandbox block at all. */
	sandbox?: PublishableSandbox;
	/** Image for `sandbox: "docker"`; defaults to the runner's `defaultSandboxImage`. Ignored on the host. */
	image?: string;
	/** Host paths bind-mounted at the same absolute path inside a docker sandbox. */
	mounts?: string[];
}

/**
 * Registers a new trigger hook in awb and returns what the hub needs to
 * point an agent at it. Creates the workdir if it doesn't exist yet.
 */
export function createAwbHook(
	name: string,
	workdir: string,
	promptTemplate: string,
	options: HookOptions = {},
): { hookUrl: string; secret: string } {
	const cfg = loadAwbConfig();
	if (cfg.hooks[name]) throw new HookExistsError(`awb hook '${name}' already exists`);

	const secret = options.secret ?? crypto.randomBytes(24).toString("hex");
	const runner = options.runner ?? "claude";
	const effort = normalizeEffort(options.effort);
	fs.mkdirSync(workdir, { recursive: true });
	cfg.hooks[name] = {
		mode: "trigger",
		consumers: [`spawn:${runner}`],
		secret,
		promptTemplate,
		workdir,
		...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
		...(options.model ? { model: options.model } : {}),
		...(effort ? { effort } : {}),
		// No block at all for the host default: an unsandboxed hook stays
		// byte-for-byte the hook the hub has always written, so nothing about
		// the existing spawn path is even re-read.
		...(options.sandbox === "docker"
			? {
					sandbox: {
						kind: "docker",
						image: options.image || defaultSandboxImage(runner),
						...(options.mounts && options.mounts.length > 0 ? { mounts: options.mounts } : {}),
						...(sandboxTokenEnv(runner).length > 0 ? { env: sandboxEnvEntries(runner) } : {}),
					},
				}
			: {}),
	};
	writeAwbConfig(cfg);

	return { hookUrl: `http://${cfg.host}:${cfg.port}/hook/${encodeURIComponent(name)}`, secret };
}

/**
 * Adds `mounts` to a hook's sandbox block, so a containerised run can open a
 * host path the hub needs it to reach — today the workflow's step-results
 * directory, which lives under the hub's own TARGET_HOME (see step-results.ts)
 * and would otherwise be invisible inside the container, since `$HOME` is
 * never mounted.
 *
 * Only docker hooks are touched: on the host there is no boundary to punch
 * through, and a remote hook's filesystem is not ours to describe. Existing
 * mounts are kept and duplicates skipped, so this is idempotent and safe to
 * call on every step transition; hooks.json is only rewritten when something
 * actually changed. Best-effort — a missing hook or an unwritable hooks.json
 * comes back `false` rather than failing the step that triggered it.
 */
export function ensureHookMounts(hookUrl: string, mounts: string[]): boolean {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const sandbox = cfg.hooks[info.name]?.sandbox as { kind?: unknown; mounts?: unknown } | undefined;
		if (!sandbox || sandbox.kind !== "docker") return false;
		const current = Array.isArray(sandbox.mounts) ? (sandbox.mounts as string[]) : [];
		const missing = mounts.filter((mount) => !current.includes(mount));
		if (missing.length === 0) return false;
		sandbox.mounts = [...current, ...missing];
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/**
 * Sets (or, with null, clears) the model a hook spawns with. The next spawn
 * reads hooks.json afresh, so this applies from then on and never touches a run
 * already in flight. Returns whether hooks.json changed; a missing or remote
 * hook, or an unwritable file, comes back false.
 */
export function setHookModel(hookUrl: string, model: string | null): boolean {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const hook = cfg.hooks[info.name];
		if (!hook) return false;
		if (model) {
			if (hook.model === model) return false;
			hook.model = model;
		} else {
			if (!("model" in hook)) return false;
			delete hook.model;
		}
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/**
 * Sets (or, with null or empty, clears) the reasoning effort a hook spawns with.
 * Like `setHookModel`: the next spawn reads hooks.json afresh, so this applies
 * from then on and never touches a run already in flight. Returns whether
 * hooks.json changed; a missing or remote hook, or an unwritable file, comes
 * back false. The level is validated by the caller (effort.ts).
 */
export function setHookEffort(hookUrl: string, effort: string | null): boolean {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const hook = cfg.hooks[info.name];
		if (!hook) return false;
		const level = normalizeEffort(effort);
		if (level) {
			if (hook.effort === level) return false;
			hook.effort = level;
		} else {
			if (!("effort" in hook)) return false;
			delete hook.effort;
		}
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/** What a workflow's agent is written as: the CLI that spawns, its model and its effort (null = the CLI's default). */
export interface HookAgent {
	runner: string;
	model: string | null;
	effort: string | null;
}

/** The CLI a hook spawns, read from its `consumers` the way `hookRuntime` reads it. */
function spawnRunnerOf(hook: Record<string, unknown>): string | null {
	const consumers = Array.isArray(hook.consumers) ? (hook.consumers as unknown[]) : [];
	for (const consumer of consumers) {
		if (typeof consumer === "string" && consumer.startsWith("spawn:")) return consumer.slice("spawn:".length);
	}
	return null;
}

/** The default docker image of `runner`, or null for a runner this hub does not know. */
function defaultImageOf(runner: string | null): string | null {
	return runner && runner in DEFAULT_SANDBOX_IMAGES ? DEFAULT_SANDBOX_IMAGES[runner as PublishableRunner] : null;
}

/**
 * The docker block of a hook, as it is for the agent `to` when it was for `from`: its image is `to`'s default only while it
 * is `from`'s default (a custom image stays), and its token variable NAMES are `to`'s (the names only: a runtime read
 * from a hook never carries a token value). Null and the host sandbox pass through; the same agent returns the block as it is.
 */
export function sandboxForAgent(sandbox: HookSandbox | null, from: string | null, to: string | null): HookSandbox | null {
	if (!sandbox || !to || from === to) return sandbox;
	const oldDefault = defaultImageOf(from);
	const newDefault = defaultImageOf(to);
	const image = newDefault && sandbox.image === oldDefault ? newDefault : sandbox.image;
	const tokenNames = new Set(Object.values(SANDBOX_TOKEN_ENV).flat());
	const kept = (sandbox.env ?? []).filter((entry) => !tokenNames.has(entry.split("=")[0]!));
	return { ...sandbox, image, env: [...kept, ...sandboxTokenEnv(to)] };
}

/**
 * Moves a hook (or a copy of one) onto the CLI `to` (contracts B1 and B5), in place: its `consumers` spawn `to`; a docker
 * sandbox keeps its resource limits, mounts and the rest, its image follows `to` only while it is the default image of
 * `from` (a custom image stays), and its token variables become those of `to`. `from` is the CLI the hook spawned before.
 */
function retargetHookAgent(hook: Record<string, unknown>, from: string | null, to: string): void {
	const consumers = Array.isArray(hook.consumers) ? (hook.consumers as unknown[]) : [];
	const next: unknown[] = [];
	let placed = false;
	for (const consumer of consumers) {
		if (typeof consumer === "string" && consumer.startsWith("spawn:")) {
			if (!placed) next.push(`spawn:${to}`);
			placed = true;
		} else {
			next.push(consumer);
		}
	}
	if (!placed) next.unshift(`spawn:${to}`);
	hook.consumers = next;
	const block = hook.sandbox as { kind?: unknown; image?: unknown; env?: unknown } | undefined;
	if (block && block.kind === "docker") {
		const oldDefault = defaultImageOf(from);
		const newDefault = defaultImageOf(to);
		if (newDefault && typeof block.image === "string" && block.image === oldDefault) block.image = newDefault;
		const tokenNames = new Set(Object.values(SANDBOX_TOKEN_ENV).flat());
		const kept = Array.isArray(block.env)
			? (block.env as unknown[]).filter((entry): entry is string => typeof entry === "string" && !tokenNames.has(entry.split("=")[0]!))
			: [];
		const env = [...kept, ...sandboxEnvEntries(to)];
		if (env.length > 0) block.env = env;
		else delete block.env;
	}
}

/**
 * Writes a workflow's new agent onto its hook (contract B1): the CLI that
 * spawns, its model and its effort. A docker hook keeps its resource limits and
 * its mounts; its image follows the agent only while it is the old agent's
 * default (a custom image stays), and its token variables become the new
 * agent's. Its Failure recovery hook, when there is one or it carries a model or
 * an effort, is refreshed from the workflow's hook with `recovery` in the same
 * write: hooks.json is written ONCE, so the agent, its model and its effort are
 * all in force or none is. Returns false when the hook is not on this machine or
 * hooks.json cannot be written. Never throws.
 */
export function setWorkflowHookAgent(
	hookUrl: string,
	agent: HookAgent,
	recovery: { runner: string | null; model: string | null; effort: string | null },
): boolean {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const source = cfg.hooks[info.name];
		if (!source) return false;
		retargetHookAgent(source, spawnRunnerOf(source), agent.runner);
		if (agent.model) source.model = agent.model;
		else delete source.model;
		applyCopyEffort(source, agent.effort);
		const name = recoveryHookName(info.name);
		if (cfg.hooks[name] !== undefined || recovery.model || recovery.effort || recovery.runner) {
			cfg.hooks[name] = recoveryCopyOf(source, recovery.model, recovery.effort, recovery.runner);
		}
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/**
 * Writes `effort` onto a COPY of a hook (the recovery and standalone hooks,
 * below), or removes the one the copy carried over from its source: a copy
 * never keeps the workflow's effort by accident.
 */
function applyCopyEffort(copy: Record<string, unknown>, effort: string | null): void {
	const level = normalizeEffort(effort);
	if (level) copy.effort = level;
	else delete copy.effort;
}

/** The name of a workflow's Failure recovery hook: its own hook's name plus `-recovery`. */
export function recoveryHookName(hookName: string): string {
	return `${hookName}-recovery`;
}

/**
 * The prompt template of a Failure recovery hook. The recovery prompt is
 * complete on its own (role, ids, URLs, token, curl examples — see
 * recovery.ts), so the template only carries it through.
 */
export const RECOVERY_PROMPT_TEMPLATE = "{{payload}}";

/**
 * The contents of a Failure recovery hook: a copy of the workflow's hook, with the recovery's prompt template, model and
 * effort. `runner` is the recovery's own agent (contract B5), or null for the workflow's: then the copy runs the
 * workflow's CLI, and otherwise it is moved onto `runner` (its image and token variables with it), so nothing of the
 * workflow's agent is kept by accident.
 */
function recoveryCopyOf(
	source: Record<string, unknown>,
	model: string | null,
	effort: string | null,
	runner: string | null,
): Record<string, unknown> {
	const copy = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
	copy.promptTemplate = RECOVERY_PROMPT_TEMPLATE;
	const workflowRunner = spawnRunnerOf(source);
	if (runner && runner !== workflowRunner) retargetHookAgent(copy, workflowRunner, runner);
	if (model) copy.model = model;
	else delete copy.model;
	applyCopyEffort(copy, effort);
	return copy;
}

/**
 * Creates or refreshes the Failure recovery hook of the workflow whose hook is
 * `hookUrl`: `<name>-recovery`, a COPY of the workflow's hook (same runner,
 * workdir, permission mode, sandbox block with its image, mounts and env, same
 * secret) whose only differences are `model` (= `model`, or none for the CLI
 * default) and the prompt template. Copied afresh every time, so a mount or a
 * token the workflow's hook gained since is carried over too. `runner` is the
 * recovery's own agent (B5), null for the workflow's: then the copy is moved onto
 * that CLI, with its image and token variables.
 *
 * Returns the recovery hook's URL and secret, or null when the workflow's hook
 * is not on this machine's broker (a remote hook is not ours to copy) or
 * hooks.json could not be written. Never throws.
 */
export function upsertRecoveryHook(
	hookUrl: string,
	model: string | null,
	effort: string | null,
	runner: string | null = null,
): { hookUrl: string; secret: string; name: string } | null {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return null;
		const cfg = loadAwbConfig();
		const source = cfg.hooks[info.name];
		if (!source) return null;
		const name = recoveryHookName(info.name);
		const copy = recoveryCopyOf(source, model, effort, runner);
		const current = cfg.hooks[name];
		if (!current || JSON.stringify(current) !== JSON.stringify(copy)) {
			cfg.hooks[name] = copy;
			writeAwbConfig(cfg);
		}
		const secret = typeof copy.secret === "string" ? copy.secret : "";
		return { hookUrl: `http://${cfg.host}:${cfg.port}/hook/${encodeURIComponent(name)}`, secret, name };
	} catch {
		return null;
	}
}

/** How the name of every standalone step's hook starts, for the workflow whose agent is `agentName`. */
function standaloneHookPrefix(agentName: string): string {
	return `${agentName}-standalone-`;
}

/** The name of a standalone step's own hook. */
export function standaloneHookName(agentName: string, stepId: string): string {
	return `${standaloneHookPrefix(agentName)}${stepId.slice(0, 8)}`;
}

export interface StandaloneHookOptions {
	/** The CLI the step runs (its effective runner). */
	runner: string;
	/** The step's effective model; null = the CLI's default. */
	model: string | null;
	/**
	 * The step's effective effort (its own, or the workflow's when it runs the
	 * workflow's agent; see `standaloneRuntime`); null = the CLI's default. Never
	 * left to the copy: the workflow's hook may carry a level of another agent.
	 */
	effort: string | null;
	/** Absent = the workflow hook's own mode; null = none (read-only). */
	permissionMode?: PublishablePermissionMode | null;
	/** The container the step runs in; null = the host. */
	sandbox: { image: string; mounts: string[] } | null;
}

/**
 * Creates or refreshes a standalone step's hook, `name` (see
 * `standaloneHookName`): a COPY of its workflow's hook (`hookUrl`) — same workdir, secret and prompt template — with the step's own
 * runner, model, effort, permission mode and sandbox. Like `upsertRecoveryHook` it is
 * copied afresh every time, so a change to the workflow's hook reaches the
 * step's next run.
 *
 * Returns the hook's URL and secret, or null when the workflow's hook is not on
 * this machine's broker or hooks.json could not be written. Never throws.
 */
export function upsertStandaloneHook(
	hookUrl: string,
	name: string,
	options: StandaloneHookOptions,
): { hookUrl: string; secret: string; name: string } | null {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return null;
		const cfg = loadAwbConfig();
		const source = cfg.hooks[info.name];
		if (!source) return null;
		const copy = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
		copy.consumers = [`spawn:${options.runner}`];
		if (options.model) copy.model = options.model;
		else delete copy.model;
		applyCopyEffort(copy, options.effort);
		if (options.permissionMode) copy.permissionMode = options.permissionMode;
		else if (options.permissionMode === null) delete copy.permissionMode;
		if (options.sandbox) {
			// The workflow's own block, when it has one, keeps its resource limits and
			// anything else the operator set by hand; the parts that belong to one
			// runner (image, token variables) are the step's.
			const base = (copy.sandbox ?? {}) as { mounts?: unknown; env?: unknown };
			const strings = (value: unknown): string[] =>
				Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
			const tokenNames = new Set(Object.values(SANDBOX_TOKEN_ENV).flat());
			const mounts = [...new Set([...strings(base.mounts), ...options.sandbox.mounts])];
			const env = [
				...strings(base.env).filter((entry) => !tokenNames.has(entry.split("=")[0]!)),
				...sandboxEnvEntries(options.runner),
			];
			const { mounts: _mounts, env: _env, ...rest } = base;
			copy.sandbox = {
				...rest,
				kind: "docker",
				image: options.sandbox.image,
				...(mounts.length > 0 ? { mounts } : {}),
				...(env.length > 0 ? { env } : {}),
			};
		} else {
			delete copy.sandbox;
		}
		const current = cfg.hooks[name];
		if (!current || JSON.stringify(current) !== JSON.stringify(copy)) {
			cfg.hooks[name] = copy;
			writeAwbConfig(cfg);
		}
		const secret = typeof copy.secret === "string" ? copy.secret : "";
		return { hookUrl: `http://${cfg.host}:${cfg.port}/hook/${encodeURIComponent(name)}`, secret, name };
	} catch {
		return null;
	}
}

/**
 * Removes the hooks of all a workflow's standalone steps, when the workflow is
 * deleted. Best-effort like `deleteAwbHook`; returns how many it removed.
 */
export function deleteStandaloneHooks(agentName: string): number {
	try {
		const cfg = loadAwbConfig();
		const names = Object.keys(cfg.hooks).filter((name) => name.startsWith(standaloneHookPrefix(agentName)));
		if (names.length === 0) return 0;
		for (const name of names) delete cfg.hooks[name];
		writeAwbConfig(cfg);
		return names.length;
	} catch {
		return 0;
	}
}

/**
 * Makes sure a GitHub-authenticated Docker hook carries the token the hub
 * resolves RIGHT NOW (see `ensureHookTokenEnv`). Called before every dispatch
 * and once at startup. Copilot still fails clearly when no usable token exists;
 * other runners continue without a token so public repositories still work.
 */
export function refreshDockerGitHubToken(hookUrl: string): { ok: true; changed: boolean } | { ok: false; message: string } {
	const runtime = hookRuntime(hookUrl);
	if (!runtime.sandbox || sandboxTokenEnv(runtime.harness).length === 0) return { ok: true, changed: false };
	const problem = runtime.harness === "copilot" ? sandboxTokenProblem("copilot", "docker") : null;
	if (problem) return { ok: false, message: problem.message };
	const resolved = resolveCopilotToken();
	if (!resolved) return { ok: true, changed: false };
	let changed = false;
	for (const name of sandboxTokenEnv(runtime.harness)) changed = ensureHookTokenEnv(hookUrl, name, resolved.token) || changed;
	return { ok: true, changed };
}

/**
 * Replaces a docker hook's bind-mount list wholesale. Returns whether hooks.json
 * was rewritten — false when the hook is missing, not docker, or unchanged.
 */
export function replaceHookMounts(hookUrl: string, mounts: string[]): boolean {
	try {
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const sandbox = cfg.hooks[info.name]?.sandbox as { kind?: unknown; mounts?: unknown } | undefined;
		if (!sandbox || sandbox.kind !== "docker") return false;
		const next = mounts.filter((mount) => typeof mount === "string" && mount.trim() !== "");
		const current = Array.isArray(sandbox.mounts) ? (sandbox.mounts as string[]) : [];
		if (current.length === next.length && current.every((mount, index) => mount === next[index])) return false;
		sandbox.mounts = next;
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/**
 * Writes hooks.json owner-only (0600): it can hold the copilot token. `mode`
 * is ignored when the file already exists and is masked by the umask, hence
 * the chmod after the write.
 */
function writeAwbConfig(cfg: AwbConfig): boolean {
	const file = awbConfigFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// Written beside the file and renamed over it: the broker re-reads hooks.json on every event, so it
	// sees the old file or the new one, never half of a write, and a crash mid-write keeps the old one.
	const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(temp, file);
	fs.chmodSync(file, 0o600);
	return true;
}

/**
 * Sets `name=value` in a Docker hook's sandbox env, so the broker
 * (which re-reads hooks.json per request) hands the CURRENT token to the
 * container: a rotated token, a fresh `gh auth login` or one pasted in Settings
 * later needs no restart. Replaces any entry for `name` (bare or valued), keeps
 * the others, and rewrites hooks.json only when the entry changed. Best-effort,
 * never throws; returns whether it rewrote the file.
 */
export function ensureHookTokenEnv(hookUrl: string, name: string, value: string): boolean {
	try {
		registerSecret(value);
		const info = inspectLocalHook(hookUrl);
		if (!info.local || !info.found || !info.name) return false;
		const cfg = loadAwbConfig();
		const hook = cfg.hooks[info.name];
		const sandbox = hook?.sandbox as { kind?: unknown; env?: unknown } | undefined;
		if (!hook || !sandbox || sandbox.kind !== "docker") return false;
		if (
			!(Array.isArray(hook.consumers) &&
				(hook.consumers as unknown[]).some((consumer) => typeof consumer === "string" && consumer.startsWith("spawn:")))
		)
			return false;
		const current = Array.isArray(sandbox.env) ? (sandbox.env as unknown[]).filter((e): e is string => typeof e === "string") : [];
		const entry = `${name}=${value}`;
		const isName = (e: string) => e === name || e.startsWith(`${name}=`);
		const at = current.findIndex(isName);
		const next = [...current.filter((e) => !isName(e))];
		next.splice(at === -1 ? next.length : at, 0, entry);
		if (current.length === next.length && current.every((e, i) => e === next[i])) return false;
		sandbox.env = next;
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

/**
 * Removes a hook from awb's hooks.json, e.g. when its owning workflow is
 * deleted. Best-effort: never throws, just reports whether it found (and
 * removed) the hook, so a workflow whose hook is already gone can still be
 * deleted cleanly.
 */
export function deleteAwbHook(name: string): boolean {
	try {
		const cfg = loadAwbConfig();
		if (!cfg.hooks[name]) return false;
		delete cfg.hooks[name];
		return writeAwbConfig(cfg);
	} catch {
		return false;
	}
}

export interface AbortOutcome {
	result: "killed" | "cancelled_queued" | "not_running" | "kill_failed" | "unreachable" | "not_local";
	confirmed: boolean;
	signal: string | null;
}

/**
 * Best-effort abort of an in-flight run on the local awb broker: POSTs the
 * hook's `/abort` endpoint with `{ jobId }`, authenticated with the hook's
 * shared secret. The broker looks up the run's process-group leader (the row
 * it registered at spawn time) and SIGTERMs/SIGKILLs the whole group — flock,
 * the bash shim, and the agent binary — which is what actually frees the
 * workdir `flock` for the next run.
 *
 * Called from `hub/workflow.ts` `abortStep` so aborting a stuck step also
 * kills the spawned process that's still holding the workdir, not just the
 * DB row (which was the old bug: the step showed `failed` but the orphaned
 * agent kept running for hours, blocking everything else on that repo).
 *
 * Never throws — a broker that's down, a hook that's gone, or a run that
 * already finished on its own all resolve to a logged warning, since none of
 * them should block the abort from settling the step in the DB. Returns
 * a typed `AbortOutcome`; `confirmed` is true only when the broker verified
 * the process exited (`killed`) or cancelled a queued job (`cancelled_queued`).
 * Old brokers that only answer `{ killed }` map to killed/not_running with
 * `confirmed: false` (unverified). `cfg` is only used for the
 * `AWB_HOME` directory lookup in `inspectLocalHook`, not for any secret.
 */
export async function abortAwbRun(hookUrl: string, secret: string, jobId: string, log: (msg: string, type?: "info" | "warning" | "error") => void): Promise<AbortOutcome> {
	const info = inspectLocalHook(hookUrl);
	if (!info.local || !info.found || !info.name) {
		log(`abort: hook not local/found, skipping broker kill`, "warning");
		return { result: "not_local", confirmed: false, signal: null };
	}
	// Build the /abort URL from the hook URL: same origin + /hook/<name>/abort.
	const abortUrl = new URL(hookUrl);
	abortUrl.pathname = `/hook/${encodeURIComponent(info.name)}/abort`;
	try {
		const res = await fetch(abortUrl, {
			method: "POST",
			headers: { "content-type": "application/json", "x-webhook-secret": secret },
			body: JSON.stringify({ jobId }),
			// Worst case on the broker is ~9s (SIGINT → SIGTERM → SIGKILL waits).
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			log(`abort: broker /abort answered ${res.status}`, "warning");
			return { result: "unreachable", confirmed: false, signal: null };
		}
		const body = (await res.json()) as { result?: unknown; killed?: boolean; signal?: unknown };
		const signal = typeof body.signal === "string" ? body.signal : null;
		let result: AbortOutcome["result"];
		let confirmed: boolean;
		if (body.result === "killed" || body.result === "cancelled_queued" || body.result === "not_running" || body.result === "kill_failed") {
			result = body.result;
			confirmed = result === "killed" || result === "cancelled_queued";
		} else {
			// Old broker: only `{ killed }`, no exit verification → never confirmed.
			result = body.killed === true ? "killed" : "not_running";
			confirmed = false;
		}
		log(`abort: broker result=${result} confirmed=${confirmed} signal=${signal ?? "none"}`);
		return { result, confirmed, signal };
	} catch (err) {
		log(`abort: broker /abort unreachable: ${String(err)}`, "warning");
		return { result: "unreachable", confirmed: false, signal: null };
	}
}

/**
 * Standalone steps: a step that runs OUTSIDE its workflow's conversation.
 *
 * Every other step is a turn of the workflow's one shared session, on the
 * workflow's one awb hook. A standalone step (kind `standalone`) has both of its
 * own: a hook named `<agentName>-standalone-<first 8 characters of its id>` and
 * a session that its first attempt starts and only its own judge and retries
 * resume. It may also override the workflow's agent, model, permission mode and
 * sandbox and reasoning effort, field by field.
 *
 * This module answers the two questions that makes necessary, for ANY step, so
 * no caller has to know which kind it is holding:
 *
 *  - `stepTarget` — which hook it runs on and with what runtime;
 *  - `stepSession` — which session it is on.
 *
 * Code that assumes "a workflow has one hook" goes through them instead of
 * reading `workflow.hookUrl` / `workflow.lastSessionId`.
 *
 * And it holds the rules on the settings themselves: which values exist and can
 * run here (`standaloneSettingsProblem`), and which of them ask for more than
 * the workflow has (`standaloneEscalation`).
 */
import * as fs from "node:fs";
import {
	sandboxForAgent,
	defaultSandboxImage,
	dockerAvailableNow,
	hookRuntime,
	missingSandboxToken,
	PUBLISHABLE_PERMISSION_MODES,
	PUBLISHABLE_RUNNERS,
	PUBLISHABLE_SANDBOXES,
	runnerInstalledNow,
	standaloneHookName,
	upsertStandaloneHook,
	type HookRuntime,
	type PublishablePermissionMode,
	type PublishableRunner,
	type PublishableSandbox,
} from "./awb.ts";
import { getAgentModelSettings, latestStepRun, type RanWith, type StandaloneFields, type Step, type Workflow } from "./db.ts";
import { workflowDockerMounts } from "./docker-mounts.ts";
import { effortProblem } from "./effort.ts";
import { modelProblem, validModelId } from "./model-catalog.ts";
import { stepResultsDir } from "./step-results.ts";

/**
 * The permission modes a standalone step may name. `readOnly` is the one awb
 * has no word for: a hook with no `permissionMode`, which is what Read-only
 * means for a workflow too.
 */
export const STANDALONE_PERMISSION_MODES = ["readOnly", ...PUBLISHABLE_PERMISSION_MODES] as const;
export type StandalonePermissionMode = (typeof STANDALONE_PERMISSION_MODES)[number];

/** What a standalone step runs with once everything it inherits is filled in. */
export interface StandaloneRuntime {
	runner: string;
	/** Null = the CLI's default. */
	model: string | null;
	/** The reasoning effort (effort.ts); null = the CLI's default. */
	effort: string | null;
	permissionMode: StandalonePermissionMode;
	sandbox: PublishableSandbox;
	/** The docker image; null on the host. */
	image: string | null;
}

/**
 * A standalone step's effective settings: its own value where it has one, the
 * workflow's where it does not. Null when the workflow's hook is not on this
 * machine, since there is then nothing to inherit from.
 *
 * Three values depend on more than their own field. A model id belongs to one
 * agent, so the workflow's model is inherited only by a step that runs the
 * workflow's agent. So does an effort level (Copilot has levels Claude does
 * not, Cursor has none at all): with another agent an inherited effort is
 * dropped and the step runs with the CLI's default. The same goes for the
 * docker image, which has to ship the agent's binary.
 */
export function standaloneRuntime(
	fields: StandaloneFields,
	workflow: Pick<Workflow, "hookUrl">,
): StandaloneRuntime | null {
	const inherited = hookRuntime(workflow.hookUrl);
	if (!inherited.harness) return null;
	const runner = fields.standaloneRunner ?? inherited.harness;
	const sameRunner = runner === inherited.harness;
	const sandbox = (fields.standaloneSandbox ?? (inherited.sandbox ? "docker" : "host")) as PublishableSandbox;
	return {
		runner,
		model: fields.standaloneModel ?? (sameRunner ? inherited.model : null),
		effort: fields.standaloneEffort ?? (sameRunner ? inherited.effort : null),
		permissionMode: (fields.standalonePermissionMode ?? inherited.permissionMode ?? "readOnly") as StandalonePermissionMode,
		sandbox,
		image:
			sandbox !== "docker"
				? null
				: inherited.sandbox && sameRunner
					? inherited.sandbox.image
					: defaultSandboxImage(runner as PublishableRunner),
	};
}

// --- on the wire ---------------------------------------------------------------

/**
 * A standalone step's settings under the names target-server knows them by. One
 * table for both directions: what the hub reports (`standaloneWireFields`) and
 * what the remote commands send it (`standaloneFieldsFromWire`).
 */
const WIRE_NAMES: [keyof StandaloneFields, string][] = [
	["standaloneRunner", "standalone_runner"],
	["standaloneModel", "standalone_model"],
	["standalonePermissionMode", "standalone_permission_mode"],
	["standaloneSandbox", "standalone_sandbox"],
	// Contract row E5: wherever standalone_model travels.
	["standaloneEffort", "standalone_effort"],
];

/** The settings of a standalone step, for target-server. Null = inherited. Empty for any other kind. */
export function standaloneWireFields(step: Pick<Step, "kind"> & StandaloneFields): Record<string, string | null> {
	if (step.kind !== "standalone") return {};
	return Object.fromEntries(WIRE_NAMES.map(([field, wire]) => [wire, step[field]]));
}

/**
 * The settings a payload from target-server carries, and only those: an edit
 * that omits one keeps it, while an explicit null means inherited. Throws on a
 * value that is neither a string nor null.
 */
export function standaloneFieldsFromWire(payload: Record<string, unknown>): Partial<StandaloneFields> {
	const fields: Partial<StandaloneFields> = {};
	for (const [field, wire] of WIRE_NAMES) {
		const value = payload[wire];
		if (value === undefined) continue;
		if (value !== null && typeof value !== "string") throw new TypeError(`${wire} must be a string or null`);
		fields[field] = value;
	}
	return fields;
}

// --- what a step may ask for -------------------------------------------------

/**
 * What a standalone step inherits from its workflow: one that exists, or one
 * about to be created from a template or as a clone.
 */
export interface InheritedRuntime {
	runner: string;
	/** Null = Read-only. */
	permissionMode: string | null;
	sandbox: PublishableSandbox;
}

/** Why a standalone step cannot be created in a workflow whose hook is elsewhere. */
export const NOT_ON_THIS_MACHINE =
	"a standalone step takes its settings from its workflow's hook, and this workflow's hook is not on this machine";

/** What the standalone steps of `workflow` inherit. Null when its hook is not on this machine. */
export function inheritedRuntime(workflow: Pick<Workflow, "hookUrl">): InheritedRuntime | null {
	const { harness, permissionMode, sandbox } = hookRuntime(workflow.hookUrl);
	return harness ? { runner: harness, permissionMode, sandbox: sandbox ? "docker" : "host" } : null;
}

/**
 * Whether a step with these settings ESCALATES, i.e. asks for more than its
 * workflow has: the settings that do, worded for whoever has to allow it, or
 * null when none does. The one place that decides it, for every way a step can
 * be created or edited.
 *
 * Leaving the workflow's container is asking for more. So is any permission
 * mode that is not the workflow's own, except the two that cannot change
 * anything (`readOnly`, `plan`): the modes are not ordered, so "a different
 * one" is as close as it gets to "a wider one". A workflow that bypasses every
 * permission has nothing above it.
 */
export function standaloneEscalation(
	fields: Pick<StandaloneFields, "standalonePermissionMode" | "standaloneSandbox">,
	from: InheritedRuntime,
): string | null {
	const asks: string[] = [];
	if (fields.standaloneSandbox === "host" && from.sandbox === "docker") {
		asks.push('standaloneSandbox "host" runs this step outside the docker sandbox its workflow runs in');
	}
	const mode = fields.standalonePermissionMode;
	const workflowMode = from.permissionMode ?? "readOnly";
	if (mode !== null && ![workflowMode, "readOnly", "plan"].includes(mode) && workflowMode !== "bypassPermissions") {
		asks.push(`standalonePermissionMode "${mode}" may let this step do more than its workflow, which runs with "${workflowMode}"`);
	}
	return asks.length > 0 ? asks.join("; ") : null;
}

/** Why one of these settings is not a value the field can have at all, or null. */
export function standaloneValueProblem(fields: StandaloneFields): string | null {
	const allowed: [keyof StandaloneFields, readonly string[]][] = [
		["standaloneRunner", PUBLISHABLE_RUNNERS],
		["standalonePermissionMode", STANDALONE_PERMISSION_MODES],
		["standaloneSandbox", PUBLISHABLE_SANDBOXES],
	];
	for (const [field, values] of allowed) {
		const value = fields[field];
		if (value !== null && !values.includes(value)) return `invalid ${field} (allowed: ${values.join(", ")})`;
	}
	return null;
}

/**
 * Why a step with these settings could not run on this machine, or null when it
 * could: the same checks, for the same reasons, as a new workflow's agent,
 * model and sandbox. Asynchronous because an installed CLI and a running docker
 * have to be asked for.
 */
export async function standaloneSettingsProblem(fields: StandaloneFields, from: InheritedRuntime): Promise<string | null> {
	const invalid = standaloneValueProblem(fields);
	if (invalid) return invalid;
	const runner = fields.standaloneRunner ?? from.runner;
	const model = fields.standaloneModel;
	if (model !== null) {
		if (!validModelId(model)) return "invalid standaloneModel id";
		const problem = modelProblem(runner, model, getAgentModelSettings().runners);
		if (problem) return `standaloneModel: ${problem}`;
	}
	// A level belongs to the agent that runs the step, the workflow's or its own.
	const effortIssue = effortProblem(runner, fields.standaloneEffort, "standaloneEffort");
	if (effortIssue) return effortIssue;
	// The workflow's agent, where the workflow runs it: whatever that needs, the
	// workflow's own steps need too.
	if (fields.standaloneRunner === null && fields.standaloneSandbox === null) return null;
	if ((fields.standaloneSandbox ?? from.sandbox) === "docker") {
		if (!(await dockerAvailableNow())) {
			return "docker is not available on this host (no docker on PATH, or the daemon isn't running), so this step could not run in it. Start Docker and retry, or use standaloneSandbox: host.";
		}
		return missingSandboxToken(runner, "docker");
	}
	if (PUBLISHABLE_RUNNERS.includes(runner as PublishableRunner) && !(await runnerInstalledNow(runner as PublishableRunner))) {
		return `runner '${runner}' is not installed on this host (install it or use standaloneSandbox: docker)`;
	}
	return null;
}

// --- where a step runs -------------------------------------------------------

/** The hook a step runs on, and what that hook spawns. */
export interface StepTarget {
	hookUrl: string;
	secret: string;
	/** The hook's name, which is also what awb names the step's run logs and free-code sessions after. */
	hookName: string;
	runtime: HookRuntime;
}

/** `hookUrl` with its hook name replaced: another hook of the same broker. */
function siblingHookUrl(hookUrl: string, name: string): string {
	try {
		const url = new URL(hookUrl);
		url.pathname = `/hook/${encodeURIComponent(name)}`;
		url.search = "";
		return url.toString();
	} catch {
		return hookUrl;
	}
}

/**
 * The hook and runtime `step` runs on: the workflow's for every kind but
 * `standalone`, the step's own for that one.
 *
 * A standalone step's runtime is read back from its hook, i.e. from what it was
 * actually dispatched with. Before its first dispatch there is no hook yet, and
 * the answer is what that dispatch would use.
 */
export function stepTarget(step: Step, workflow: Workflow): StepTarget {
	if (step.kind !== "standalone") {
		return {
			hookUrl: workflow.hookUrl,
			secret: workflow.secret,
			hookName: workflow.agentName,
			runtime: hookRuntime(workflow.hookUrl),
		};
	}
	const hookName = standaloneHookName(workflow.agentName, step.id);
	const hookUrl = siblingHookUrl(workflow.hookUrl, hookName);
	let runtime = hookRuntime(hookUrl);
	if (!runtime.harness) {
		const planned = standaloneRuntime(step, workflow);
		runtime = {
			harness: planned?.runner ?? null,
			workdir: hookRuntime(workflow.hookUrl).workdir,
			sandbox: planned?.sandbox === "docker" && planned.image ? { kind: "docker", image: planned.image } : null,
			permissionMode: planned && planned.permissionMode !== "readOnly" ? planned.permissionMode : null,
			model: planned?.model ?? null,
			effort: planned?.effort ?? null,
		};
	}
	return { hookUrl, secret: workflow.secret, hookName, runtime };
}

/**
 * The runtime a session is READ with (contract B6, `ranWith`): the hook's, with the agent the run that opened the session
 * was dispatched with in place of the hook's, so a conversation an earlier agent ran is read with that agent after the
 * workflow changed. A null record (a run before this version, or none yet) reads with the hook's agent, as before.
 */
export function readRuntimeOf(runtime: HookRuntime, ranWith: RanWith | null): HookRuntime {
	if (!ranWith) return runtime;
	// A docker session is read in the image and with the token variables of the agent that ran it: the hook may name another's.
	return {
		...runtime,
		harness: ranWith.runner,
		model: ranWith.model,
		effort: ranWith.effort,
		sandbox: sandboxForAgent(runtime.sandbox, runtime.harness, ranWith.runner),
	};
}

/** The runtime a step's conversation is read with: its hook (its own, for a standalone step), on the agent it last ran with. */
export function conversationRuntimeOf(step: Step, workflow: Workflow): HookRuntime {
	return readRuntimeOf(stepTarget(step, workflow).runtime, step.ranWith);
}

/**
 * The session the workflow's conversation views read (session-info, open-terminal, the tokens CLI): the latest step's
 * session with the agent that run belongs to, else the workflow's last session with its hook's agent.
 */
export function mainConversationOf(workflow: Workflow): { sessionId: string | null; runtime: HookRuntime } {
	const hook = hookRuntime(workflow.hookUrl);
	const latest = latestStepRun(workflow.id);
	if (latest) return { sessionId: latest.sessionId, runtime: readRuntimeOf(hook, latest.ranWith) };
	return { sessionId: workflow.lastSessionId, runtime: hook };
}

/** What the quota gate needs to know about an agent launch (quota-gate.ts). */
export interface LaunchRuntime {
	/** Null when the hook is not on this machine: no quota readings. */
	runner: string | null;
	model: string | null;
	/** A Copilot launch in a Docker sandbox: it spends the quota of the token the hub gives it, not of the host's login. */
	dockerToken: boolean;
}

function launchRuntimeOf(runner: string | null, model: string | null, docker: boolean): LaunchRuntime {
	return { runner, model, dockerToken: runner === "copilot" && docker };
}

/** The CLI a workflow's Failure recovery runs with (contract B5): its own agent, or the workflow's while it has none. */
export function effectiveRecoveryRunner(workflow: Workflow): string | null {
	return workflow.recoveryRunner ?? hookRuntime(workflow.hookUrl).harness;
}

/** The runtime a workflow's Failure recovery agent launches with: its CLI (B5) on its recovery model. */
export function recoveryRuntime(workflow: Workflow): LaunchRuntime {
	const runtime = hookRuntime(workflow.hookUrl);
	return launchRuntimeOf(effectiveRecoveryRunner(workflow), workflow.recoveryModel, runtime.sandbox !== null);
}

/**
 * The runner and model an agent launch of `step` runs with: the ones the quota
 * gate checks (quota-gate.ts). A standalone step's own settings (its runner,
 * its model, the workflow's where it inherits), read from the settings rather
 * than from its hook, which only the dispatch refreshes; every other kind runs
 * on the workflow's hook. A null runner (the hook is not on this machine) has
 * no quota readings.
 */
export function launchRuntime(step: Step, workflow: Workflow): LaunchRuntime {
	if (step.kind === "standalone") {
		const planned = standaloneRuntime(step, workflow);
		if (planned) return launchRuntimeOf(planned.runner, planned.model, planned.sandbox === "docker");
		const runtime = stepTarget(step, workflow).runtime;
		return launchRuntimeOf(runtime.harness, runtime.model, runtime.sandbox !== null);
	}
	const runtime = hookRuntime(workflow.hookUrl);
	return launchRuntimeOf(runtime.harness, runtime.model, runtime.sandbox !== null);
}

/**
 * The session `step` is on: its own, or — for a step of the shared conversation
 * that has not reported one yet — the workflow's. A standalone step never falls
 * back to the workflow's, which is a conversation it is not part of.
 */
export function stepSession(step: Step, workflow: Workflow): string | null {
	return step.kind === "standalone" ? step.sessionId : (step.sessionId ?? workflow.lastSessionId);
}

/**
 * Creates or refreshes a standalone step's hook from its workflow's, with the
 * step's effective settings. Called before every dispatch of the step. Returns
 * false when it could not: the workflow's hook is not on this machine, or
 * hooks.json cannot be written.
 */
export function ensureStandaloneHook(step: Step, workflow: Workflow): boolean {
	const effective = standaloneRuntime(step, workflow);
	if (!effective) return false;
	let sandbox: { image: string; mounts: string[] } | null = null;
	if (effective.sandbox === "docker" && effective.image) {
		// Created here, before it is ever mounted: docker replaces a missing
		// bind-mount source with a root-owned directory the hub cannot write to.
		try {
			fs.mkdirSync(stepResultsDir(workflow.agentName), { recursive: true });
		} catch {
			// Unwritable TARGET_HOME: `workflowDockerMounts` leaves the directory out.
		}
		sandbox = { image: effective.image, mounts: workflowDockerMounts(workflow) };
	}
	const own = step.standalonePermissionMode;
	const hook = upsertStandaloneHook(workflow.hookUrl, standaloneHookName(workflow.agentName, step.id), {
		runner: effective.runner,
		model: effective.model,
		// Always written, never left to the copy: the workflow's hook carries the
		// workflow's effort, which belongs to the step only when it runs the
		// workflow's agent and has none of its own (`standaloneRuntime`).
		effort: effective.effort,
		// Only an override is written. An inherited mode keeps whatever the
		// workflow's hook says, including one this hub would not publish itself.
		...(own === null ? {} : { permissionMode: own === "readOnly" ? null : (own as PublishablePermissionMode) }),
		sandbox,
	});
	return hook !== null;
}

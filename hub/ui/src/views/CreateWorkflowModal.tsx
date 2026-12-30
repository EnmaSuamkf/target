import { useEffect, useRef, useState } from "react";
import {
	ApiError,
	getDockerMountSettings,
	listConversations,
	listHostCapabilities,
	openConversationTerminal,
	previewConversation,
} from "../api/client.ts";
import {
	PERMISSION_MODES,
	type CloneWorkflowInput,
	type CopilotTokenRequired,
	type CopilotTokenStatus,
	type Conversation,
	type CreateWorkflowInput,
	type PermissionMode,
	type Runner,
	type RunnerAvailability,
	type RunnerModel,
	type Sandbox,
	type SandboxAvailability,
	type Template,
	type Workflow,
} from "../api/types.ts";
import { CopilotTokenPanel } from "../components/CopilotTokenPanel.tsx";
import { DirectoryBrowser } from "../components/DirectoryBrowser.tsx";
import { DockerMountEditor } from "../components/DockerMountEditor.tsx";
import { Field } from "../components/Field.tsx";
import { Modal } from "../components/Modal.tsx";
import { PrivilegeConfirm } from "../components/PrivilegeConfirm.tsx";
import { usePermissions, requires } from "../hooks/usePermissions.ts";
import { useTargetDetail, useTargetList } from "../hooks/useTargets.ts";
import { isUsableCopy, templateOptionLabel } from "../lib/catalogCopy.ts";
import { needsCopilotToken, tokenInfoLine, tokenSubmitBlock } from "../lib/copilotToken.ts";
import {
	CLI_DEFAULT_EFFORT,
	cloneEffortField,
	createEffortField,
	effortControl,
	effortForAgent,
	effortLevels,
	effortOptions,
	seedEffort,
} from "../lib/effort.ts";
import {
	agentChoiceText,
	cloneRecoveryFields,
	createRecoveryFields,
	draftForAgent,
	hubHasWorkflowAgents,
	recoveryAgentChoices,
	recoveryDraftOf,
	type AgentDraft,
	WORKFLOW_AGENT_LABEL,
} from "../lib/agent.ts";
import { prettyPath, relativeTime, truncate } from "../lib/format.ts";
import type { PrivilegeRefusal } from "../lib/standalone.ts";
import styles from "./CreateWorkflowModal.module.css";

/**
 * New-workflow dialog.
 *
 * Permission modes are described rather than listed as bare enum values,
 * because the choice decides what the workflow's agent may do on this machine.
 * `bypassPermissions` additionally requires `acceptBypassRisk: true` — the
 * server rejects it otherwise — so it's gated behind an explicit checkbox with
 * the consequence spelled out instead of hidden in a `<select>` option.
 *
 * The sandbox sits right next to the runtime because the two answer different
 * halves of the same question — which CLI runs the steps, and where it runs —
 * and because the sandbox is what bounds the permission choice below it:
 * `bypassPermissions` in a container means "anything inside these mounts",
 * not "anything on this machine". Both selectors are built from what the host
 * reports it can actually run (`GET /api/runners`), never from the static
 * option lists below: an agent CLI that isn't installed, or a docker whose
 * daemon isn't reachable, is not offered at all rather than offered and left
 * to fail at the workflow's first step. That probe does not include models.
 * The Model field stays on CLI default until "List models" (`?models=1`),
 * because building the catalog reads each CLI's config and used to stall the
 * hub every time this dialog opened. The Effort beside it needs no such click:
 * the same probe returns each agent's levels (`efforts`), and an agent without
 * levels (Cursor, free-code) gets a line saying the effort goes in the model id
 * instead. An older hub returns no levels: then there is no Effort at all, and
 * no effort is sent.
 *
 * The conversation picker under the runtime is the "run this workflow on a
 * conversation you're already having" path. It reads the chosen runtime's
 * on-disk sessions (`GET /api/conversations`), and the order is deliberate: the
 * agent selector above it is the filter, so picking an agent narrows
 * the list to that harness's conversations. "Open in terminal" reopens the
 * selected one in a real terminal window, because the titles alone are not
 * enough to be sure it's the right conversation, and this is not something you
 * want to discover was wrong two steps in.
 *
 * Picking one is not an import: the workflow RESUMES that session, so the agent
 * begins with the whole conversation rather than a summary of it (see
 * hub/conversations.ts). That is why picking one also TAKES OVER the working
 * directory field instead of merely proposing a value — the harness resumes a
 * session relative to the directory it ran in, so a workflow continuing a
 * conversation has exactly one directory it can run in, and the server refuses
 * any other. The field stays visible, and read-only, rather than disappearing:
 * where the agent will run is not something to hide because it was decided for
 * you.
 *
 * ## Clone mode
 *
 * Given a `source` workflow the same form becomes the CLONE dialog, seeded from
 * that workflow: the proposed name, and the runtime it actually runs under. It
 * is the same form on purpose — a clone is a new workflow, and everything you
 * may decide when creating one you may decide when copying one, rather than
 * being handed a fixed copy to go and edit afterwards.
 *
 * Two fields are dropped in clone mode, because the clone already answers what
 * they ask: "create from a conversation" (the copy inherits the original's
 * context) and "start from template" (it inherits the original's steps).
 * Leaving them in would offer to seed a second set of steps on top of the
 * copied ones, and a second context to fight the copied one. What they'd have
 * decided is stated instead, above the form, as what is about to be copied.
 *
 * ## Steps that ask for more than the workflow has
 *
 * A template, or the workflow being cloned, can carry standalone steps with
 * permissions or a sandbox of their own. When what this form creates would give
 * them more than the workflow itself gets, the hub refuses, and the refusal is
 * shown here (`PrivilegeConfirm`) for the operator to agree to or to change the
 * form. Agreeing sends the same request again with `acceptBypassRisk`.
 */

const PERMISSION_OPTIONS: { value: "" | PermissionMode; label: string; description: string }[] = [
	{ value: "", label: "Read-only (default)", description: "The agent can answer but cannot write files or run commands." },
	{ value: "acceptEdits", label: "acceptEdits", description: "Can write files inside the workflow's sandbox." },
	{ value: "auto", label: "auto", description: "Harness decides per action." },
	{ value: "dontAsk", label: "dontAsk", description: "Never prompts for confirmation." },
	{ value: "plan", label: "plan", description: "Planning only — no execution." },
	{
		value: "bypassPermissions",
		label: "bypassPermissions",
		description: "No restrictions at all — arbitrary command execution on this machine.",
	},
];

const SANDBOX_OPTIONS: { value: Sandbox; label: string; description: string }[] = [
	{
		value: "host",
		label: "This machine (default)",
		description: "The agent runs directly on this machine, as you — its permissions are the only limit.",
	},
	{
		value: "docker",
		label: "Docker container",
		description:
			"Every step runs inside a container. Only the working directory and the harness's own state are mounted, so the agent can't reach the rest of your filesystem.",
	},
];

const RUNNER_OPTIONS: { value: Runner; label: string; description: string }[] = [
	{ value: "claude", label: "Claude Code (default)", description: "Steps run on claude -p / claude --resume." },
	{
		value: "free-code",
		label: "free-code",
		description: "Steps run on the free-code CLI; sessions are .jsonl files chained the same way.",
	},
	{
		value: "cursor",
		label: "Cursor Agent",
		description: "Steps run on the Cursor Agent CLI (`agent`); sessions resume by chat id with --workspace.",
	},
	{
		value: "codex", label: "OpenAI Codex", description: "Run steps with codex exec and resume by thread ID.",
	},
	{
		value: "copilot",
		label: "GitHub Copilot",
		description: "Steps run on the GitHub Copilot CLI (`copilot`); sessions are chained by session id with --resume.",
	},
];

/**
 * Mirrors the server's `DEFAULT_SANDBOX_IMAGES` (hub/awb.ts) so the image box
 * shows the image the workflow will actually get. It's per runner because the
 * runner's binary is the container command — the claude image has no
 * `free-code` in it.
 */
const DEFAULT_IMAGES: Record<Runner, string> = {
	claude: "target-agent:latest",
	"free-code": "target-agent-freecode:latest",
	cursor: "target-agent-cursor:latest",
	copilot: "target-agent-copilot:latest",
	codex: "target-agent-codex:latest",
};

/** The Dockerfile in this repo each default image is built from (hub/awb.ts `BUILDABLE_SANDBOX_IMAGES`). */
const DOCKERFILES: Record<Runner, string> = {
	claude: "Dockerfile",
	"free-code": "Dockerfile.free-code",
	cursor: "Dockerfile.cursor",
	copilot: "Dockerfile.copilot",
	codex: "Dockerfile.codex",
};

/** The CLI binary each runner execs inside the image (hub/awb.ts `RUNNER_BINARIES`). */
const BINARIES: Record<Runner, string> = {
	claude: "claude",
	"free-code": "free-code",
	cursor: "agent",
	copilot: "copilot",
	codex: "codex",
};

/**
 * One picker row: title, the last two directory segments (the part that tells
 * same-titled sessions apart) and the age. Kept short on purpose — the native
 * popup is as wide as its longest option, so long rows overflow the form. The
 * full title and path are in the option's tooltip.
 */
function conversationOptionLabel(option: Conversation): string {
	const segments = (option.workdir ?? "").split("/").filter(Boolean);
	const dir = segments.length > 2 ? `…/${segments.slice(-2).join("/")}` : prettyPath(option.workdir) || "unknown dir";
	return `${truncate(option.title, 48)} · ${dir} · ${relativeTime(option.updatedAt)}`;
}

/** The refusals this dialog answers itself, instead of leaving them to a toast. */
export type CreateRefusal = CopilotTokenRequired | PrivilegeRefusal;

/** What a clone is proposed as — mirrors the hub's `cloneName` (hub/workflow.ts). */
function cloneName(name: string): string {
	return `Clone - ${name}`;
}

export function CreateWorkflowModal({
	open,
	templates,
	source,
	onClose,
	onCreate,
	onClone,
}: {
	open: boolean;
	templates: Template[];
	/** Set to turn this into the clone dialog for that workflow — see "Clone mode". */
	source?: Workflow | null;
	onClose: () => void;
	/**
	 * Resolves with the hub's structured refusal when that is why it failed (the
	 * caller already skipped its error toast): `copilot_token_required`, which
	 * opens the token panel with the server's message, or
	 * `accept_bypass_risk_required`, which asks to confirm it. void/null otherwise.
	 */
	onCreate: (input: CreateWorkflowInput) => Promise<CreateRefusal | null | void>;
	/** Called instead of `onCreate` in clone mode; same contract. */
	onClone: (input: CloneWorkflowInput) => Promise<CreateRefusal | null | void>;
}): React.JSX.Element {
	const { can } = usePermissions();
	const canCreate = can("client.workflows.create");
	const cloning = !!source;
	const [name, setName] = useState("");
	const [workdir, setWorkdir] = useState("");
	const [runner, setRunner] = useState<Runner>("claude");
	// "" = CLI default. Always an id from the selected agent's enabled list (or the
	// clone source's own grandfathered one).
	const [model, setModel] = useState("");
	// "" = CLI default. Always one of the selected agent's levels (lib/effort.ts).
	const [effort, setEffort] = useState("");
	// The Failure recovery's own agent, model and effort (contract B5). Drawn only when the hub says it takes them: an
	// older hub gets no recovery fields, and none are sent. "" is the workflow's own agent.
	const [recovery, setRecovery] = useState<AgentDraft>({ runner: "", model: "", effort: "" });
	const [workflowAgents, setWorkflowAgents] = useState(false);
	const [sandbox, setSandbox] = useState<Sandbox>("host");
	const [image, setImage] = useState("");
	const [permissionMode, setPermissionMode] = useState<"" | PermissionMode>("");
	const [templateId, setTemplateId] = useState("");
	const [acceptRisk, setAcceptRisk] = useState(false);
	const [saving, setSaving] = useState(false);
	const [browsing, setBrowsing] = useState(false);
	const [runners, setRunners] = useState<RunnerAvailability[]>([]);
	const [sandboxes, setSandboxes] = useState<SandboxAvailability[]>([]);
	const [loadingRunners, setLoadingRunners] = useState(true);
	// Null until "List models". Kept apart from `runners` so the install probe
	// (which does not carry models) cannot wipe a list that already arrived.
	const [modelOptions, setModelOptions] = useState<Partial<Record<Runner, RunnerModel[]>> | null>(null);
	const [loadingModels, setLoadingModels] = useState(false);
	const [modelsError, setModelsError] = useState<string | null>(null);
	const modelsRequest = useRef(0);
	// True when the GET /api/runners probe threw (hub down / network blip).
	// Distinct from "probe returned no installed runners": a failed probe must
	// NOT silently degrade to offering both, so it surfaces an explicit error
	// and disables submission until the operator retries.
	const [probeFailed, setProbeFailed] = useState(false);
	// The conversation this workflow is created from, if any — see the header
	// comment. Keyed by session id, which is the only handle the API takes.
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [conversationTotal, setConversationTotal] = useState(0);
	const [conversationId, setConversationId] = useState("");
	const [conversationQuery, setConversationQuery] = useState("");
	// What the operator wants said INSIDE the adopted conversation before the
	// first step ("from here on, answer in Spanish"). Delivered as the context
	// step's own turn — with the conversation itself no longer copied anywhere,
	// this is the only prose a create carries.
	const [conversationNote, setConversationNote] = useState("");
	// The workdir this workflow will run in came from the conversation, not from
	// the operator — which the field says, and which is why it's read-only.
	const [workdirFromConversation, setWorkdirFromConversation] = useState(false);
	const [loadingConversations, setLoadingConversations] = useState(false);
	const [conversationError, setConversationError] = useState<string | null>(null);
	// Bumped by Refresh. A conversation you had seconds ago should be one click
	// away, without closing and reopening the form to trigger a refetch.
	const [conversationNonce, setConversationNonce] = useState(0);
	const [preview, setPreview] = useState<string | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [opening, setOpening] = useState(false);
	const [terminalNote, setTerminalNote] = useState<string | null>(null);
	// Copilot inside a container needs a GitHub token the hub can hand in; the
	// panel reports what it finds so submit can wait for one. `tokenNotice` is
	// the server's own message when its check disagreed with ours at submit.
	const [tokenStatus, setTokenStatus] = useState<CopilotTokenStatus | null>(null);
	const [tokenNotice, setTokenNotice] = useState<string | null>(null);
	// The hub refused because a standalone step would get more than this workflow,
	// and whether the operator agreed to that.
	const [privilegeRefusal, setPrivilegeRefusal] = useState<PrivilegeRefusal | null>(null);
	const [acceptPrivileges, setAcceptPrivileges] = useState(false);
	const [defaultDockerMounts, setDefaultDockerMounts] = useState<string[]>([]);
	const [dockerMounts, setDockerMounts] = useState<string[]>([]);
	// Targets: a new workflow may join a milestone (optional); a clone joins the
	// source's milestone only when asked, because scheduled runs are clones too.
	const [targetId, setTargetId] = useState("");
	const [milestoneId, setMilestoneId] = useState("");
	const [sameMilestone, setSameMilestone] = useState(false);
	const { targets } = useTargetList(open && !cloning);
	const { detail: chosenTarget } = useTargetDetail(open && !cloning && targetId !== "" ? targetId : null);
	const targetMilestones = chosenTarget?.milestones ?? [];
	// A Target picked without choosing a milestone proposes its first one.
	const chosenMilestoneId = milestoneId !== "" ? milestoneId : (targetMilestones[0]?.id ?? "");

	// Fresh form on every open — or, in clone mode, one seeded from the workflow
	// being copied, so the dialog opens showing what the clone WOULD be and every
	// field is a change to that rather than something to re-enter. Also fetch
	// which agent CLIs are installed on the host so the runtime selector below
	// only offers ones the operator can actually run, and default-selects the
	// first installed runner. A failed probe (hub unreachable) is surfaced as an
	// explicit error and disables submission — it never silently degrades to
	// offering both runners, since an uninstalled agent must not be selectable.
	useEffect(() => {
		if (!open) return;
		setName(source ? cloneName(source.name) : "");
		// `chosenWorkdir`, never `workdir`: a source on its own per-agent sandbox
		// must not hand that directory to the clone's agent.
		setWorkdir(source?.chosenWorkdir ?? "");
		setSandbox(source?.sandbox ?? "host");
		setImage(source?.image ?? "");
		setDockerMounts(source?.dockerMounts ?? []);
		// A mode this form can't offer (awb publishes more than the UI does) reads
		// as the default rather than seeding a value with no matching option.
		setPermissionMode(
			source && PERMISSION_MODES.includes(source.permissionMode as PermissionMode)
				? (source.permissionMode as PermissionMode)
				: "",
		);
		setTemplateId("");
		setTargetId("");
		setMilestoneId("");
		setSameMilestone(false);
		setAcceptRisk(false);
		setBrowsing(false);
		setLoadingRunners(true);
		setProbeFailed(false);
		modelsRequest.current += 1;
		setModelOptions(null);
		setLoadingModels(false);
		setModelsError(null);
		setConversations([]);
		setConversationTotal(0);
		setConversationId("");
		setConversationQuery("");
		setConversationNote("");
		setWorkdirFromConversation(false);
		setConversationError(null);
		setPreview(null);
		setTerminalNote(null);
		let cancelled = false;
		void (async () => {
			let avail: RunnerAvailability[] = [];
			let boxes: SandboxAvailability[] = [];
			let failed = false;
			let supportsAgents = false;
			try {
				const [caps, mountSettings] = await Promise.all([listHostCapabilities(), getDockerMountSettings()]);
				if (!cancelled) setDefaultDockerMounts(mountSettings.mounts);
				avail = caps.runners;
				supportsAgents = hubHasWorkflowAgents(caps);
				boxes = caps.sandboxes;
			} catch {
				// Hub down / network blip — record it so the selector shows an
				// explicit error instead of degrading to offering both runners.
				failed = true;
			}
			if (cancelled) return;
			setRunners(avail);
			setSandboxes(boxes);
			setProbeFailed(failed);
			setLoadingRunners(false);
			setWorkflowAgents(supportsAgents);
			// The source's own runtime, when this host still has it installed —
			// a clone of a free-code workflow on a machine that has since lost the
			// binary falls back to what can actually run, since offering it would
			// only buy a workflow that dies at its first step.
			const inherited = avail.find((r) => r.id === source?.harness && r.installed)?.id;
			const chosen = inherited ?? avail.find((r) => r.installed)?.id ?? "claude";
			setRunner(chosen);
			setModel(modelFor(chosen));
			// A clone starts on its source's recovery agent; a create on the workflow's own (empty).
			setRecovery(source ? recoveryDraftOf(source) : { runner: "", model: "", effort: "" });
			setEffort(effortForAgent(seedEffort(source, chosen), effortLevels(avail, chosen)));
		})();
		return () => {
			cancelled = true;
		};
		// Seeded per open and per workflow, NOT per render: the app re-renders this
		// every 2s (the poll) with a fresh `source` object, and depending on the
		// object itself would re-seed the form every two seconds, on top of
		// whatever was being typed into it.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, source?.id]);

	// The model a runner starts on: the clone source's, only while the runner is
	// the one the source used (an id belongs to one CLI); otherwise CLI default.
	const modelFor = (next: Runner): string => (source?.model && source.harness === next ? source.model : "");

	const listModels = (): void => {
		const request = ++modelsRequest.current;
		setLoadingModels(true);
		setModelsError(null);
		void listHostCapabilities({ models: true })
			.then((caps) => {
				if (modelsRequest.current !== request) return;
				const next: Partial<Record<Runner, RunnerModel[]>> = {};
				for (const entry of caps.runners) next[entry.id] = entry.models ?? [];
				setModelOptions(next);
			})
			.catch(() => {
				if (modelsRequest.current !== request) return;
				setModelsError("Couldn't load models. The workflow can still use the CLI default.");
			})
			.finally(() => {
				if (modelsRequest.current === request) setLoadingModels(false);
			});
	};

	const changeRunner = (next: Runner): void => {
		setRunner(next);
		// The Failure recovery on the workflow's own agent follows it: a model or level the new agent does not have is cleared.
		setRecovery((current) =>
			current.runner === ""
				? draftForAgent(current, "", modelOptions?.[next]?.map((m) => m.id) ?? null, effortLevels(runners, next))
				: current,
		);
		setModel(modelFor(next));
		// A level belongs to an agent: one the new agent does not have is cleared.
		setEffort((current) => effortForAgent(current, effortLevels(runners, next)));
	};

	// A refusal is about the exact choices that were sent: changing any of the
	// ones it depends on drops it, and what was agreed to with it. The next
	// submit asks the hub again.
	useEffect(() => {
		setPrivilegeRefusal(null);
		setAcceptPrivileges(false);
	}, [open, source?.id, templateId, permissionMode, sandbox, runner]);

	// The conversation list is per runtime — that IS the agent filter — so it is
	// refetched whenever the selected runtime changes, and any conversation
	// already picked is dropped with it (a claude session id means nothing to
	// free-code). Waits for the runner probe, since before it lands `runner` is
	// only the provisional default. Skipped entirely in clone mode, where the
	// picker isn't rendered: reading every session on the machine to populate a
	// control nobody can see is work, and an unauthorised read there would raise
	// an error about a field that isn't on the form.
	useEffect(() => {
		if (!open || cloning || loadingRunners || probeFailed) return;
		setConversationId("");
		// Dropping the conversation drops the directory it dictated, or the form
		// would keep a read-only path belonging to a session it is no longer
		// continuing.
		setWorkdirFromConversation((taken) => {
			if (taken) setWorkdir("");
			return false;
		});
		setPreview(null);
		setTerminalNote(null);
		setLoadingConversations(true);
		setConversationError(null);
		let cancelled = false;
		void (async () => {
			try {
				const found = await listConversations(runner);
				if (cancelled) return;
				setConversations(found.conversations);
				setConversationTotal(found.total);
			} catch (err) {
				if (cancelled) return;
				setConversations([]);
				setConversationTotal(0);
				// A missing admin token is the common case and has an obvious fix, so
				// it's named rather than shown as a bare "unauthorized".
				setConversationError(
					err instanceof ApiError && err.isAuth
						? "Enter your admin token to browse this machine's conversations."
						: err instanceof Error
							? err.message
							: "Couldn't read this machine's conversations.",
				);
			} finally {
				if (!cancelled) setLoadingConversations(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [open, cloning, runner, loadingRunners, probeFailed, conversationNonce]);

	const conversation = conversations.find((c) => c.sessionId === conversationId) ?? null;
	// Free-text narrowing over title and directory. With hundreds of sessions on
	// a working machine, scrolling a <select> to find "the one about the login
	// bug" is not a realistic way to find it.
	const query = conversationQuery.trim().toLowerCase();
	const visibleConversations = query
		? conversations.filter(
				(c) => c.title.toLowerCase().includes(query) || (c.workdir ?? "").toLowerCase().includes(query),
			)
		: conversations;

	/**
	 * Adopting a conversation TAKES the working directory — it doesn't propose
	 * one. The harness resumes a session relative to the directory it ran in, so
	 * this is the only directory in which the workflow can pick that conversation
	 * up; the server refuses any other. Overwriting something the operator typed
	 * is the honest outcome here (the field goes read-only and says why), because
	 * the alternative is a form that looks like it accepted a choice the create
	 * will reject.
	 *
	 * Deselecting hands the field back, empty, rather than leaving the departed
	 * conversation's path behind as if it had been chosen.
	 */
	const pickConversation = (sessionId: string): void => {
		setConversationId(sessionId);
		setPreview(null);
		setTerminalNote(null);
		const picked = conversations.find((c) => c.sessionId === sessionId);
		if (picked?.workdir) {
			setWorkdir(picked.workdir);
			setWorkdirFromConversation(true);
			setBrowsing(false);
			return;
		}
		// Either "no conversation", or one whose transcript never recorded a
		// directory — which can't be continued at all, and is reported below.
		if (workdirFromConversation) setWorkdir("");
		setWorkdirFromConversation(false);
	};

	const openInTerminal = async (): Promise<void> => {
		if (!conversation) return;
		setOpening(true);
		setTerminalNote(null);
		try {
			const result = await openConversationTerminal(conversation.runner, conversation.sessionId);
			setTerminalNote(`Opened in a terminal at ${prettyPath(result.workdir)}.`);
		} catch (err) {
			setTerminalNote(err instanceof Error ? err.message : "Couldn't open a terminal.");
		} finally {
			setOpening(false);
		}
	};

	const togglePreview = async (): Promise<void> => {
		if (preview !== null) {
			setPreview(null);
			return;
		}
		if (!conversation) return;
		setPreviewing(true);
		try {
			const result = await previewConversation(conversation.runner, conversation.sessionId);
			setPreview(result.preview.text);
		} catch (err) {
			setPreview(err instanceof Error ? err.message : "Couldn't read that conversation.");
		} finally {
			setPreviewing(false);
		}
	};

	const bypass = permissionMode === "bypassPermissions";
	// Only installed runners are selectable: `RUNNER_OPTIONS` is used to look up
	// each installed runner's label/description, never as the source of the
	// option list, so an uninstalled CLI is never offered — not even as a
	// disabled "(not installed)" entry.
	const installedOptions = runners
		.filter((r) => r.installed)
		.map((r) => RUNNER_OPTIONS.find((o) => o.value === r.id))
		.filter((o): o is { value: Runner; label: string; description: string } => o !== undefined);
	const probeDone = !loadingRunners && !probeFailed;
	// CLI default until "List models". After that, the models Settings has enabled
	// for the selected agent. A clone whose source already uses an id Settings has
	// since disabled keeps it as an extra option (grandfathered) rather than
	// silently switching models. Before the list lands the source id is shown
	// plainly, so the select still has an option for the value it holds.
	const modelsLoaded = modelOptions !== null;
	const enabledModels = modelOptions?.[runner] ?? [];
	const grandfathered =
		modelsLoaded && source?.model && source.harness === runner && !enabledModels.some((m) => m.id === source.model)
			? source.model
			: null;
	const unloadedModel = !modelsLoaded && model !== "" ? model : null;
	// The Effort beside the Model: the selected agent's levels from the probe, a
	// line for an agent that takes its effort in the model id, or nothing at all
	// (older hub, or the probe has not answered).
	const effortCtl = effortControl(effortLevels(runners, runner), runner);
	// The Failure recovery's agent: "" is the workflow's own, so its models and levels are the workflow's agent's.
	const recoveryEffective = recovery.runner === "" ? runner : recovery.runner;
	const recoveryModelList = modelOptions?.[recoveryEffective as Runner] ?? [];
	const recoveryCtl = effortControl(effortLevels(runners, recoveryEffective), recoveryEffective);
	const noInstalled = probeDone && installedOptions.length === 0;
	// Same rule as the runners above, for the same reason: a sandbox this host
	// can't run is not offered at all. Without docker the selector is left with
	// "This machine" alone — picking a container on a machine with no daemon
	// only buys a workflow that dies at its first step, and the server refuses
	// it anyway. Before the probe lands nothing is available, so the option
	// can't flash in and out; `host` is the state's default and stays valid.
	const availableSandboxOptions = SANDBOX_OPTIONS.filter(
		(option) => sandboxes.find((s) => s.id === option.value)?.available ?? false,
	);
	const dockerUnavailable = probeDone && !availableSandboxOptions.some((o) => o.value === "docker");
	const sandboxDisabled = loadingRunners || probeFailed || availableSandboxOptions.length === 0;
	const runnerDisabled = loadingRunners || probeFailed || noInstalled;
	const runnerError = probeFailed
		? "Couldn't reach the hub to verify installed agent CLIs. Please retry."
		: noInstalled
			? "No agent CLI is installed on this machine. Install `claude`, `free-code`, `agent` (Cursor), `codex`, or `copilot` to create a workflow."
			: undefined;
	const runnerHint = loadingRunners
		? "Checking which agent CLIs are installed on this machine…"
		: installedOptions.find((o) => o.value === runner)?.description ?? "";
	// A conversation whose transcript never recorded a working directory can't be
	// continued: there is nowhere to resume it from. Caught here so the form says
	// so at the moment it's picked, rather than at submit — the server refuses it
	// either way.
	const unusableConversation = !!conversation && !conversation.workdir;
	// The probe has to have succeeded with at least one installed runner before
	// a workflow can be created — otherwise the form would POST a runner the
	// host can't spawn (or, on a failed probe, one it couldn't even verify).
	const tokenBlock = tokenSubmitBlock(runner, sandbox, tokenStatus);
	const canSubmit =
		probeDone &&
		tokenBlock === null &&
		installedOptions.length > 0 &&
		name.trim() !== "" &&
		!unusableConversation &&
		(!bypass || acceptRisk) &&
		(privilegeRefusal === null || acceptPrivileges) &&
		// A Target was picked: it needs a milestone to put the workflow in.
		(targetId === "" || chosenMilestoneId !== "") &&
		!saving &&
		canCreate;

	const showRefusal = (refused: CreateRefusal): void => {
		if (refused.error === "accept_bypass_risk_required") {
			setPrivilegeRefusal(refused);
			setAcceptPrivileges(false);
			return;
		}
		setTokenStatus(refused.status);
		setTokenNotice(refused.message);
	};

	const submit = async (ev: React.FormEvent): Promise<void> => {
		ev.preventDefault();
		if (!canSubmit) return;
		setSaving(true);
		try {
			if (source) {
				// Every field, empty ones included: to the clone endpoint an absent key
				// means "keep the source's", so a field the operator CLEARED has to be
				// sent as empty or the clearing is silently undone.
				const input: CloneWorkflowInput = {
					name: name.trim(),
					workdir: workdir.trim(),
					runner,
					// Left out while it is still the source's own model on the same
					// runner, so a model Settings has since disabled is inherited
					// instead of re-validated; otherwise sent, empty = CLI default.
					...(model === modelFor(runner) && source.harness === runner ? {} : { model }),
					// Same rule for the effort; never sent to a hub that knows none.
					...cloneEffortField(effort, effortCtl, source, runner),
					// The clone's Failure recovery agent, model and effort; never sent to a hub without the agent controls.
					...cloneRecoveryFields(workflowAgents, recovery, { runner }, source ? { runner: source.harness, recovery: recoveryDraftOf(source) } : null),
					sandbox,
					image: sandbox === "docker" ? image.trim() : "",
					...(sandbox === "docker" ? { dockerMounts } : {}),
					permissionMode,
					...(bypass || privilegeRefusal ? { acceptBypassRisk: true } : {}),
					// Only when ticked: the source's milestone is never inherited.
					...(sameMilestone && source.milestone ? { milestoneId: source.milestone.id } : {}),
				};
				const refused = await onClone(input);
				if (refused) showRefusal(refused);
				return;
			}
			const input: CreateWorkflowInput = { name: name.trim() };
			if (workdir.trim()) input.workdir = workdir.trim();
			if (runner !== "claude") input.runner = runner;
			if (sandbox !== "host") input.sandbox = sandbox;
			if (sandbox === "docker" && image.trim()) input.image = image.trim();
			if (sandbox === "docker" && dockerMounts.length > 0) input.dockerMounts = dockerMounts;
			if (permissionMode) input.permissionMode = permissionMode;
			if (model) input.model = model;
			Object.assign(input, createEffortField(effort, effortCtl));
			Object.assign(input, createRecoveryFields(workflowAgents, recovery));
			if (templateId) input.templateId = templateId;
			if (targetId !== "" && chosenMilestoneId !== "") input.milestoneId = chosenMilestoneId;
			if (conversation) {
				input.conversation = { runner: conversation.runner, sessionId: conversation.sessionId };
				// Only with a conversation to say it in: a note alone is ignored by the
				// server (a workflow still can't be born with free-text context).
				if (conversationNote.trim()) input.conversationNote = conversationNote.trim();
			}
			if (bypass || privilegeRefusal) input.acceptBypassRisk = true;
			const refused = await onCreate(input);
			if (refused) showRefusal(refused);
		} finally {
			setSaving(false);
		}
	};

	const selectedOption = PERMISSION_OPTIONS.find((o) => o.value === permissionMode);

	return (
		<Modal
			open={open}
			title={source ? "Clone workflow" : "New workflow"}
			description={
				source
					? `Creates a second workflow from “${source.name}”, with a dedicated agent and hook of its own. Everything below starts as that workflow's and can be changed here.`
					: "Creates a dedicated agent and hook. Its steps then run in order on one shared session."
			}
			onClose={onClose}
			footer={
				<>
					<button type="button" className="btn" onClick={onClose} disabled={saving}>
						Cancel
					</button>
					<button
						type="submit"
						form="create-workflow"
						className="btn btn--primary"
						disabled={!canSubmit}
						title={canCreate ? undefined : requires("client.workflows.create")}
					>
						{source ? (saving ? "Cloning…" : "Clone workflow") : saving ? "Creating…" : "Create workflow"}
					</button>
				</>
			}
		>
			<form id="create-workflow" className={styles.form} onSubmit={submit}>
				{/* What the clone gets for free, said where the two fields that would
				    otherwise ask for it used to be. The steps are the copy's reason to
				    exist, so the count is stated rather than implied. */}
				{source && (
					<p className={styles.copied}>
						Copies <strong>{source.progress.total} step{source.progress.total === 1 ? "" : "s"}</strong>, in order,
						with their acceptance criteria and review settings
						{source.hasConversationContext ? ", and this workflow's conversation context" : ""}. Nothing from its runs
						comes across: the clone starts as a draft with every step pending.
					</p>
				)}

				<Field label="Name" required>
					{(props) => (
						<input
							{...props}
							type="text"
							className="input"
							value={name}
							placeholder="e.g. release-notes"
							onChange={(ev) => setName(ev.target.value)}
							required
							autoFocus
						/>
					)}
				</Field>

				<Field
					label="Working directory"
					hint={
						workdirFromConversation
							? "Fixed by the conversation this workflow continues — the agent has to run where that conversation ran, or it can't pick the session up. Clear the conversation below to choose a directory again."
							: "Where this workflow's agent works. Leave empty for a dedicated sandbox under ~/.target/sandboxes/. Type a path or browse with …"
					}
				>
					{(props) => (
						<div className={styles.workdirRow}>
							<input
								{...props}
								type="text"
								className="input"
								value={workdir}
								placeholder="~/my-project"
								readOnly={workdirFromConversation}
								onChange={(ev) => setWorkdir(ev.target.value)}
							/>
							<button
								type="button"
								className="btn"
								disabled={workdirFromConversation}
								onClick={() => setBrowsing((value) => !value)}
								aria-expanded={browsing}
								aria-label="Browse directories"
								title="Browse directories"
							>
								…
							</button>
						</div>
					)}
				</Field>

				{browsing && !workdirFromConversation && (
					<DirectoryBrowser
						initialPath={workdir}
						onSelect={(path) => {
							setWorkdir(path);
							setBrowsing(false);
						}}
						onClose={() => setBrowsing(false)}
					/>
				)}

				<Field
					label="Agent runtime"
					hint={runnerHint}
					{...(runnerError ? { error: runnerError } : {})}
				>
					{(props) => (
						<select
							{...props}
							className="select"
							value={runnerDisabled ? "" : runner}
							disabled={runnerDisabled}
							onChange={(ev) => changeRunner(ev.target.value as Runner)}
						>
							{loadingRunners ? (
								<option value="" disabled>
									Loading installed agents…
								</option>
							) : probeFailed ? (
								<option value="" disabled>
									Hub unreachable
								</option>
							) : noInstalled ? (
								<option value="" disabled>
									No agent CLI installed
								</option>
							) : (
								installedOptions.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))
							)}
						</select>
					)}
				</Field>

				<Field
					label="Model"
					hint={
						!modelsLoaded
							? model === ""
								? "CLI default until you list models. List models loads the ones enabled in Settings for this agent."
								: "List models to see the other models enabled in Settings for this agent."
							: model === ""
								? "The agent's own CLI picks the model. Enable more models in Settings > Agent models."
								: cloning && model === source?.model
									? "Copied from the original workflow."
									: "Applies from the next step this workflow runs."
					}
					{...(modelsError ? { error: modelsError } : {})}
				>
					{(props) => (
						<div className={styles.modelRow}>
							<select
								{...props}
								className="select"
								value={model}
								disabled={runnerDisabled}
								onChange={(ev) => setModel(ev.target.value)}
							>
								<option value="">CLI default</option>
								{unloadedModel && <option value={unloadedModel}>{unloadedModel}</option>}
								{grandfathered && <option value={grandfathered}>{grandfathered} (not enabled in Settings)</option>}
								{enabledModels.map((m) => (
									<option key={m.id} value={m.id}>
										{m.label === m.id ? m.id : `${m.label} (${m.id})`}
									</option>
								))}
							</select>
							<button
								type="button"
								className={`btn btn--sm${loadingModels ? " btn--busy" : ""}`}
								disabled={loadingModels}
								aria-busy={loadingModels}
								aria-label={loadingModels ? "Loading models" : undefined}
								onClick={listModels}
							>
								{loadingModels ? <span className="spinner" aria-hidden="true" /> : "List models"}
							</button>
						</div>
					)}
				</Field>

				{effortCtl.kind === "picker" && (
					<Field
						label="Effort"
						hint={
							cloning && effort !== "" && effort === seedEffort(source, runner)
								? "Copied from the original workflow."
								: "How much the agent reasons. CLI default is what the agent's CLI is configured with."
						}
					>
						{(props) => (
							<select
								{...props}
								className="select"
								value={effort}
								disabled={runnerDisabled}
								onChange={(ev) => setEffort(ev.target.value)}
								data-create-effort
							>
								<option value="">{CLI_DEFAULT_EFFORT}</option>
								{effortOptions(effortCtl.levels, effort).map((level) => (
									<option key={level} value={level}>
										{level}
									</option>
								))}
							</select>
						)}
					</Field>
				)}
				{effortCtl.kind === "explain" && (
					<div className={styles.effortNote} data-create-effort-explain>
						<span className="label">Effort</span>
						<p className="hint">{effortCtl.text}</p>
					</div>
				)}

				{/* The Failure recovery's agent, with its model and effort. Drawn only when the hub takes them (workflowAgents). */}
				{workflowAgents && (
					<>
						<Field
							label="Recovery agent"
							hint={
								recovery.runner === ""
									? "Workflow's agent: the workflow's own agent fixes a step that failed for good."
									: "The agent that fixes a step that failed for good, then relaunches the workflow."
							}
						>
							{(props) => (
								<select
									{...props}
									className="select"
									value={recovery.runner}
									disabled={runnerDisabled}
									onChange={(ev) => {
										const next = ev.target.value;
										const forAgent = next === "" ? runner : next;
										const enabledIds = modelOptions?.[forAgent as Runner]?.map((m) => m.id) ?? null;
										setRecovery((current) => draftForAgent(current, next, enabledIds, effortLevels(runners, forAgent)));
									}}
									data-create-recovery-agent
								>
									{recoveryAgentChoices(runners).map((choice) => (
										<option key={choice.value === "" ? "workflow" : choice.value} value={choice.value}>
											{choice.value === "" ? WORKFLOW_AGENT_LABEL : agentChoiceText(choice)}
										</option>
									))}
								</select>
							)}
						</Field>
						<Field
							label="Recovery model"
							hint={
								modelOptions
									? "Models enabled in Settings for the recovery agent. CLI default is what its CLI is configured with."
									: "List models to choose one enabled in Settings for the recovery agent."
							}
						>
							{(props) => (
								<select
									{...props}
									className="select"
									value={recovery.model}
									disabled={runnerDisabled}
									onChange={(ev) => setRecovery({ ...recovery, model: ev.target.value })}
									data-create-recovery-model
								>
									<option value="">CLI default</option>
									{recovery.model !== "" && !recoveryModelList.some((m) => m.id === recovery.model) && (
										<option value={recovery.model}>{recovery.model}</option>
									)}
									{recoveryModelList.map((m) => (
										<option key={m.id} value={m.id}>
											{m.label === m.id ? m.id : `${m.label} (${m.id})`}
										</option>
									))}
								</select>
							)}
						</Field>
						{recoveryCtl.kind === "picker" && (
							<Field label="Recovery effort" hint="How much the recovery agent reasons. CLI default never takes the workflow's effort.">
								{(props) => (
									<select
										{...props}
										className="select"
										value={recovery.effort}
										disabled={runnerDisabled}
										onChange={(ev) => setRecovery({ ...recovery, effort: ev.target.value })}
										data-create-recovery-effort
									>
										<option value="">{CLI_DEFAULT_EFFORT}</option>
										{effortOptions(recoveryCtl.levels, recovery.effort).map((level) => (
											<option key={level} value={level}>
												{level}
											</option>
										))}
									</select>
								)}
							</Field>
						)}
						{recoveryCtl.kind === "explain" && (
							<div className={styles.effortNote} data-create-recovery-explain>
								<span className="label">Recovery effort</span>
								<p className="hint">{recoveryCtl.text}</p>
							</div>
						)}
					</>
				)}

				{/* Not in clone mode: the copy's context is the original's, and a second
				    one imported here would only fight it. */}
				{!cloning && (
					<Field
					label="Run on a conversation"
					hint={
						loadingConversations
							? `Reading this machine's ${runner} conversations…`
							: conversations.length === 0 && !conversationError
								? `No ${runner} conversations found on this machine. Only conversations this machine has on disk can be continued.`
								: query
									? `${visibleConversations.length} of ${conversations.length} match “${conversationQuery.trim()}”.`
									: conversationTotal > conversations.length
										? `Showing the ${conversations.length} most recent of ${conversationTotal}. Search to reach the rest.`
										: `${conversations.length} conversation${conversations.length === 1 ? "" : "s"} — the workflow resumes the chosen one, so its agent starts with that whole conversation instead of a summary, and its steps continue the thread. The list follows the agent runtime above.`
					}
					{...(conversationError
						? { error: conversationError }
						: unusableConversation
							? {
									error:
										"This conversation's transcript doesn't record the directory it ran in, so a workflow has nowhere to resume it from. Pick another one.",
								}
							: {})}
				>
					{(props) => (
						<div className={styles.conversationPicker}>
							<div className={styles.conversationRow}>
								<input
									type="search"
									className="input"
									value={conversationQuery}
									placeholder="Search by what was said, or by directory…"
									disabled={runnerDisabled || conversations.length === 0}
									aria-label="Search conversations"
									onChange={(ev) => setConversationQuery(ev.target.value)}
								/>
								{/* Just had the conversation you want? It appears here without
								    closing and reopening the form. */}
								<button
									type="button"
									className="btn"
									disabled={runnerDisabled || loadingConversations}
									onClick={() => setConversationNonce((n) => n + 1)}
									title="Re-read this machine's conversations"
								>
									{loadingConversations ? "Reading…" : "Refresh"}
								</button>
							</div>
							<div className={styles.conversationRow}>
								<select
									{...props}
									className="select"
									value={conversationId}
									disabled={runnerDisabled || loadingConversations || conversations.length === 0}
									onChange={(ev) => pickConversation(ev.target.value)}
								>
									<option value="">No conversation — start a fresh session</option>
									{visibleConversations.map((option) => (
										<option
											key={option.sessionId}
											value={option.sessionId}
											title={`${option.title}\n${prettyPath(option.workdir) || "unknown dir"}`}
										>
											{conversationOptionLabel(option)}
										</option>
									))}
								</select>
								{/* The titles are one line of a long conversation; this is how you
								    confirm it's the right one before importing it. */}
								<button
									type="button"
									className="btn"
									disabled={!conversation || opening}
									onClick={() => void openInTerminal()}
									title="Reopen this conversation in a terminal window"
								>
									{opening ? "Opening…" : "Open in terminal"}
								</button>
							</div>
						</div>
					)}
					</Field>
				)}

				{!cloning && conversation && (
					<div className={styles.conversation}>
						<p className={styles.conversationMeta}>
							{conversation.runner} · {prettyPath(conversation.workdir) || "unknown directory"} ·{" "}
							{Math.max(1, Math.round(conversation.sizeBytes / 1024))} KB · last active {relativeTime(conversation.updatedAt)}
						</p>
						{/* Said plainly, because it is the one consequence that isn't
						    reversible: the steps are spoken into a conversation the operator
						    owns and will reopen. */}
						<p className={styles.conversationMeta}>
							This workflow's steps will run inside this conversation — reopening it later shows them there.
						</p>
						{/* The tail, not the import: there is no import. */}
						<button type="button" className="btn btn--ghost" onClick={() => void togglePreview()} disabled={previewing}>
							{previewing ? "Reading…" : preview !== null ? "Hide the end of the conversation" : "Show the end of the conversation"}
						</button>
						{preview !== null && <pre className={styles.preview}>{preview}</pre>}
						{terminalNote && <p className={styles.conversationMeta}>{terminalNote}</p>}
					</div>
				)}

				{/* Only with a conversation to say it in: the server ignores a note
				    without one, and a workflow still can't be created with free-text
				    context. */}
				{!cloning && conversation && !unusableConversation && (
					<Field
						label="Say this first (optional)"
						hint="Delivered as one turn in that conversation, before the first step — for what the workflow should do differently from here on. The conversation itself needs no summarising: the agent still has it."
					>
						{(props) => (
							<textarea
								{...props}
								className="input"
								rows={3}
								value={conversationNote}
								placeholder="e.g. From here on, work only on the parser and answer in Spanish."
								onChange={(ev) => setConversationNote(ev.target.value)}
							/>
						)}
					</Field>
				)}

				<Field
					label="Sandbox"
					hint={
						loadingRunners
							? "Checking what this machine can run…"
							: dockerUnavailable
								? "Docker isn't available on this machine (no docker on PATH, or its daemon isn't running), so only this machine is offered. Install/start Docker and re-run the installer to enable container workflows."
								: SANDBOX_OPTIONS.find((o) => o.value === sandbox)?.description ?? ""
					}
				>
					{(props) => (
						<select
							{...props}
							className="select"
							value={sandboxDisabled ? "" : sandbox}
							disabled={sandboxDisabled}
							onChange={(ev) => setSandbox(ev.target.value as Sandbox)}
						>
							{sandboxDisabled ? (
								<option value="" disabled>
									{loadingRunners ? "Checking this machine…" : "Hub unreachable"}
								</option>
							) : (
								availableSandboxOptions.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))
							)}
						</select>
					)}
				</Field>

				{sandbox === "docker" && (
					<Field
						label="Container image"
						hint={`Optional — leave empty for ${DEFAULT_IMAGES[runner]}, built from this repo's ${DOCKERFILES[runner]}. It must ship the ${BINARIES[runner]} binary, or steps die with exit 127. The image is per workflow, so a Python repo and a Node repo can use different ones.${runner === "copilot" ? " Copilot also needs a GitHub token, handled right below." : ""}`}
					>
						{(props) => (
							<input
								{...props}
								type="text"
								className="input"
								value={image}
								placeholder={DEFAULT_IMAGES[runner]}
								onChange={(ev) => setImage(ev.target.value)}
							/>
						)}
					</Field>
				)}

				{sandbox === "docker" && (
					<Field
						label="Bind mounts"
						hint={
							defaultDockerMounts.length > 0
								? `Settings defaults are applied automatically: ${defaultDockerMounts.join(", ")}. Add workflow-only paths below.`
								: "Host paths mounted at the same absolute path inside the container. Configure shared defaults in Settings."
						}
					>
						{() => <DockerMountEditor mounts={dockerMounts} onChange={setDockerMounts} disabled={saving} />}
					</Field>
				)}

				{needsCopilotToken(runner, sandbox) && (
					<Field
						label="GitHub token for Copilot"
						hint="Copilot inside a container has no keyring login, so the hub hands it a GitHub token from this machine."
					>
						{() => (
							<>
								<CopilotTokenPanel
									notice={tokenNotice}
									disabled={saving}
									onStatusChange={(next) => {
										setTokenStatus(next);
										if (next?.usable) setTokenNotice(null);
									}}
								/>
								{tokenStatus && tokenInfoLine(tokenStatus) && (
									<p className="hint">Steps will use this token; it is refreshed before every step.</p>
								)}
								{tokenBlock && <p className="hint">{tokenBlock}</p>}
							</>
						)}
					</Field>
				)}

				<Field label="Agent permissions" {...(selectedOption ? { hint: selectedOption.description } : {})}>
					{(props) => (
						<select
							{...props}
							className="select"
							value={permissionMode}
							onChange={(ev) => {
								setPermissionMode(ev.target.value as "" | PermissionMode);
								setAcceptRisk(false);
							}}
						>
							{PERMISSION_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					)}
				</Field>

				{bypass && (
					<label className={styles.risk}>
						<input type="checkbox" checked={acceptRisk} onChange={(ev) => setAcceptRisk(ev.target.checked)} />
						<span>
							<strong>I understand the risk.</strong> Every step of this workflow will be able to run any command on
							this machine with no permission checks.
						</span>
					</label>
				)}

				{/* Also not in clone mode: the copy's steps are the original's, and a
				    template would seed a second set on top of them. */}
				{!cloning && templates.length > 0 && (
					<Field label="Start from template" hint="Optional — seeds the workflow with the template's steps.">
						{(props) => (
							<select
								{...props}
								className="select"
								value={templateId}
								onChange={(ev) => setTemplateId(ev.target.value)}
							>
								<option value="">No template — start empty</option>
								{templates.map((template) => (
									<option key={template.id} value={template.id} disabled={!isUsableCopy(template)}>
										{templateOptionLabel(template)}
									</option>
								))}
							</select>
						)}
					</Field>
				)}

				{/* Optional: the Targets milestone the new workflow joins (last in it). */}
				{!cloning && (
					<div className={styles.targetRow}>
						<Field label="Target" hint="Optional — the workflow joins a milestone of this target.">
							{(props) => (
								<select
									{...props}
									className="select"
									value={targetId}
									onChange={(ev) => {
										setTargetId(ev.target.value);
										setMilestoneId("");
									}}
								>
									<option value="">No target</option>
									{targets.map((t) => (
										<option key={t.id} value={t.id}>
											{t.name}
										</option>
									))}
								</select>
							)}
						</Field>
						<Field
							label="Milestone"
							{...(targetId !== "" && chosenTarget && targetMilestones.length === 0
								? { error: "This target has no milestones yet. Add one in the Targets tab." }
								: {})}
						>
							{(props) => (
								<select
									{...props}
									className="select"
									value={targetId === "" ? "" : chosenMilestoneId}
									disabled={targetId === "" || targetMilestones.length === 0}
									onChange={(ev) => setMilestoneId(ev.target.value)}
								>
									{targetId === "" || targetMilestones.length === 0 ? (
										<option value="">—</option>
									) : (
										targetMilestones.map((m) => (
											<option key={m.id} value={m.id}>
												M{m.position} · {m.title}
											</option>
										))
									)}
								</select>
							)}
						</Field>
					</div>
				)}

				{/* A clone is in no milestone unless asked: scheduled runs are clones too. */}
				{source?.milestone && source.target && (
					<label className={styles.sameMilestone}>
						<input type="checkbox" checked={sameMilestone} onChange={(ev) => setSameMilestone(ev.target.checked)} />
						<span>
							<strong>Add to the same milestone</strong> — {source.target.name} › M{source.milestone.position} ·{" "}
							{source.milestone.title}, last in it.
						</span>
					</label>
				)}

				{privilegeRefusal && (
					<PrivilegeConfirm
						title={
							source
								? "The hub didn't clone it: a step asks for more than the clone allows"
								: "The hub didn't create it: a step asks for more than the workflow allows"
						}
						reasons={[privilegeRefusal.message]}
						accepted={acceptPrivileges}
						onAccepted={setAcceptPrivileges}
						acceptLabel={
							source ? "Clone the workflow with that step anyway." : "Create the workflow with that step anyway."
						}
						disabled={saving}
						reveal
					/>
				)}
			</form>
		</Modal>
	);
}

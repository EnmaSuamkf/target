import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AttachmentField,
	OverridableStepStatus,
	OverridableWorkflowStatus,
	SessionInfo,
	StagedStepImages,
	StandaloneSettings,
	Step,
	StepConfigInput,
	StepNoteTheme,
	ResourceSelection,
	ResourceSet,
	ScheduleInput,
	Tcp,
	TcpSelection,
	Template,
	Workflow,
} from "../api/types.ts";
import { OVERRIDABLE_WORKFLOW_STATUSES, startActionFor } from "../api/types.ts";
import type { RetryStepWithAgentInput } from "../api/client.ts";
import { AgentCard } from "../components/AgentCard.tsx";
import {
	missingPermissionText,
	stepAgentLine,
	stepAgentsShown,
	type AgentDraft,
	type RetryScope,
	workflowHasRecoveryAgent,
} from "../lib/agent.ts";
import { agentCardShown } from "../lib/agent-controls.ts";
import { ArchivedBadge, Badge, ScheduleBadge } from "../components/Badge.tsx";
import { MissedOnceActions } from "../components/MissedOnceActions.tsx";
import { CollapsibleSection } from "../components/CollapsibleSection.tsx";
import { WorkflowModelFact } from "../components/WorkflowModelFact.tsx";
import { TargetFact } from "../components/TargetFact.tsx";
import { RecoveryFields } from "../components/RecoveryFields.tsx";
import { parseMaxRecoveries } from "../lib/recovery.ts";
import { DockerMountEditor } from "../components/DockerMountEditor.tsx";
import { CopyTooltip } from "../components/CopyTooltip.tsx";
import { useToast } from "../components/Toast.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ExpandableTextarea } from "../components/ExpandableTextarea.tsx";
import { PrivilegeConfirm } from "../components/PrivilegeConfirm.tsx";
import { ProgressBar } from "../components/Progress.tsx";
import { StepKindToggle, type StepFormKind } from "../components/StepKindToggle.tsx";
import { Switch } from "../components/Switch.tsx";
import { usePermissions, requires } from "../hooks/usePermissions.ts";
import { useStagedImages } from "../hooks/useStagedImages.ts";
import { isUsableCopy, templateOptionLabel } from "../lib/catalogCopy.ts";
import { copyText } from "../lib/copyText.ts";
import { prettyPath, relativeTime } from "../lib/format.ts";
import { canMoveStep } from "../lib/stepMove.ts";
import { hasLiveSchedule, scheduleAvailability } from "../lib/scheduleForm.ts";
import { isMissedOnce } from "../lib/scheduleNotices.ts";
import { isArmedInstance, SCHEDULED_ARMED_TITLE } from "../lib/scheduleView.ts";
import {
	INHERIT_ALL,
	standaloneConfirmed,
	standaloneInput,
	type PrivilegeRefusal,
	type StandaloneWorkflow,
} from "../lib/standalone.ts";
import { isArchivable } from "../lib/workflowFilter.ts";
import { quotaWaitPausable, quotaWaitStepId, type QuotaRecheckOutcome } from "../lib/quotaWait.ts";
import {
	adoptNewlyVisibleSteps,
	reconcileSelectionWithServer,
	seedSelectionFromSteps,
	selectionAfterPoll,
	absorbServerSelectedPending,
	shouldPushSelectionToServer,
	serverSelectedIds,
	setsEqual,
	stepIdsForStartRunWithServer,
	stepStatuses,
	workflowRunActive,
} from "../lib/stepSelection.ts";
import { ContextPanel } from "./ContextPanel.tsx";
import { RciPanel } from "./RciPanel.tsx";
import { TcpPanel } from "./TcpPanel.tsx";
import { BranchAgentFields, CommandStepFields } from "./CommandStepFields.tsx";
import { RenameWorkflowModal } from "./RenameWorkflowModal.tsx";
import { ScheduleModal, type ScheduleSaveResult } from "./ScheduleModal.tsx";
import { SeriesPanel } from "./SeriesPanel.tsx";
import { SessionPanel } from "./SessionPanel.tsx";
import { StandaloneStepFields } from "./StandaloneStepFields.tsx";
import { QuotaWaitPanel } from "./QuotaWaitPanel.tsx";
import { StepItem } from "./StepItem.tsx";
import { WorkflowCanvas } from "./WorkflowCanvas.tsx";
import styles from "./WorkflowDetail.module.css";

/**
 * The selected workflow: header with status and progress, the run controls, the
 * step list, and the context/session blocks.
 *
 * Two rules from the engine drive the controls:
 *
 * - **One Start button.** Which endpoint it hits depends on status —
 *   draft→start, paused→resume, completed/failed→restart (`start` refuses
 *   those). `startActionFor` owns that mapping; the operator never picks.
 * - **Selection is explicit.** `start`/`resume`/`restart` send the checked step
 *   ids and the engine runs exactly those. An empty selection runs nothing, so
 *   the button is disabled and says why rather than silently no-op'ing. A step
 *   unticks itself when it finishes `done` (`selectionAfterPoll`), so the boxes
 *   keep meaning "what the next run should do" instead of drifting back to
 *   "everything"; after a whole run that leaves nothing ticked, and Start over
 *   asks for a choice — "Select all" is one click. And every toggle is also
 *   pushed to the hub the moment it happens (`onSelectionChange`), so a box
 *   unticked MID-RUN really is skipped when the in-flight step finishes — the
 *   engine never dispatches a step whose checkbox says no.
 * - **A `waiting` workflow has no Start at all.** It's held at a step's
 *   manual-review gate, and the only ways out are on that step: Continue to
 *   approve it and carry on, or Abort to refuse it and stop (the server refuses
 *   a Start on it), so the button says so instead of failing.
 * - **The status picker overrules all of that.** It doesn't run anything: it
 *   records what really happened when the engine's verdict is wrong (a run that
 *   ran out of tokens, a callback that never landed). The hub then leaves that
 *   status alone until the workflow is run again, and the badge is marked as
 *   set by hand.
 * - **An archived workflow runs nothing.** The hub answers 409 `archived` to
 *   start/resume/restart and a step's Retry, so those buttons are disabled
 *   and say to unarchive first. Only completed/failed workflows can be
 *   archived; Archive is disabled (with the reason) on any other status.
 *
 * `onBack` is passed only when this pane is the whole screen (a phone, where
 * the workflow list is not next to it) — it's what turns "the detail half of a
 * split view" into "a screen you can leave".
 *
 * The steps themselves are shown in one of two ways, chosen by the toggle above
 * them: as the **list** (every control the workflow has), or as the **canvas**
 * (`WorkflowCanvas` — the same steps as cards, wired by arrows, with a circle on
 * each judged step and a box on each step that is handed to a subagent). The
 * canvas edits nothing; clicking a card there switches back to the list and
 * scrolls to that step, so there is exactly one place a workflow can be changed.
 *
 * **Start switches to the canvas.** Once a run is in flight the question stops
 * being "what is in this workflow" (the list) and becomes "where is it now"
 * (the canvas), so pressing the run control answers the second one without
 * being asked. It is the only thing that picks the view for the operator, and
 * the toggle above the steps takes it straight back.
 */
/** Which of the two renderings of the same steps is on screen. */
type StepsView = "list" | "canvas";

/** Pause on a workflow waiting for quota (docs/quota.md, "The operator"). */
const PAUSE_QUOTA_WAIT_TITLE =
	"Pause the quota wait: the wait is kept, marked paused by you, and nothing resumes on its own until Resume.";
/** Resume on a paused quota wait. */
const RESUME_QUOTA_WAIT_TITLE =
	"Resume: rechecks the quota at once. If it allows the launch, the deferred step runs once; otherwise the workflow waits for quota again.";

export function WorkflowDetail({
	workflow,
	steps,
	sessionInfo,
	templates,
	tcps,
	resourceSets,
	showTcpCatalog = false,
	showRciCatalog = false,
	busy,
	onBack,
	onStart,
	onStop,
	onClone,
	onRename,
	onDelete,
	onArchive,
	onUnarchive,
	onSaveSchedule,
	onCancelSchedule,
	onRunMissedNow,
	onDismissMissed,
	onSetStatus,
	onSaveContext,
	onSaveTcps,
	onSaveResources,
	onSaveDockerMounts,
	onSaveModel,
	onSaveRecoveryModel,
	onSaveEffort,
	onSaveRecoveryEffort,
	onSaveCardModel,
	onSaveCardEffort,
	onSetWorkflowAgent,
	onCancelWorkflowAgent,
	onSaveRecoveryAgent,
	onRetryStepWithAgent,
	onAbortRecovery,
	onRecheckQuotaWait,
	onAttachImages,
	onRemoveAttachment,
	onOpenTerminal,
	onAddStep,
	onSaveStep,
	onRemoveStep,
	onAbortStep,
	abortingStepId,
	onRunStep,
	onContinueStep,
	onOpenStepConversation,
	onAddStepAfter,
	onSetStepStatus,
	onMoveStep,
	onAddStepsFromTemplate,
	onSelectionChange,
	onAddNote,
	onEditNote,
	onRemoveNote,
	onSelectWorkflow,
	onSaveTargetLink,
	onOpenTarget,
}: {
	workflow: Workflow;
	steps: Step[];
	sessionInfo: SessionInfo | null;
	templates: Template[];
	tcps: Tcp[];
	resourceSets: ResourceSet[];
	showTcpCatalog?: boolean;
	showRciCatalog?: boolean;
	busy: boolean;
	/** Only supplied when the list isn't on screen beside this pane. */
	onBack?: () => void;
	onStart: (stepIds: string[]) => void;
	onStop: () => void;
	/** Opens the clone dialog for this workflow — the new-workflow form, seeded from it. */
	onClone: () => void;
	/** Saves a new name; resolves true only when the server stored it. */
	onRename: (name: string) => Promise<boolean>;
	onDelete: () => void;
	/** Archives this (completed/failed) workflow: hidden from the default list, not runnable until unarchived. */
	onArchive: () => void;
	/** Brings an archived workflow back so it can run again. */
	onUnarchive: () => void;
	/** Schedules this workflow, or changes the schedule of its armed instance. */
	onSaveSchedule: (input: ScheduleInput) => Promise<ScheduleSaveResult>;
	/** Cancels its schedule; resolves true when the hub did. */
	onCancelSchedule: () => Promise<boolean>;
	/** A missed `once`: run it now — the one manual run an unfired scheduled instance allows. */
	onRunMissedNow: () => void;
	/** A missed `once`: give up on it; it becomes a normal workflow. */
	onDismissMissed: () => void;
	/** Forces the workflow's status by hand; never runs anything. */
	onSetStatus: (status: OverridableWorkflowStatus) => void;
	/** Resolves true only when the server really stored the context. */
	onSaveContext: (context: string) => Promise<boolean>;
	onSaveTcps: (tcpSelections: TcpSelection[]) => Promise<boolean>;
	onSaveResources: (resourceSelections: ResourceSelection[]) => Promise<boolean>;
	onSaveDockerMounts: (mounts: string[]) => Promise<boolean>;
	/** Resolves true when the server stored the model (empty = CLI default). */
	onSaveModel: (model: string) => Promise<boolean>;
	/** Saves the Failure recovery model (empty string = CLI default) through the recovery-model route. */
	onSaveRecoveryModel: (model: string) => Promise<boolean>;
	/** Saves the workflow's effort (empty string = CLI default) through the effort route. */
	onSaveEffort: (effort: string) => Promise<boolean>;
	/** Saves Failure recovery's effort (empty string = CLI default) through the recovery-effort route. */
	onSaveRecoveryEffort: (effort: string) => Promise<boolean>;
	/** The agent card's Model and effort row: resolves null when the server stored the model, else the reason to show next to it. */
	onSaveCardModel: (model: string) => Promise<string | null>;
	/** The agent card's effort: as `onSaveCardModel`. */
	onSaveCardEffort: (effort: string) => Promise<string | null>;
	/**
	 * Changes the workflow's agent with its model and effort in one request. Resolves null when the hub took it (applied
	 * now, or waiting for the work in flight), else the text to show next to the control.
	 */
	onSetWorkflowAgent: (draft: AgentDraft) => Promise<string | null>;
	/** Cancels the change waiting for the work in flight. Resolves null when cancelled, else the text to show. */
	onCancelWorkflowAgent: () => Promise<string | null>;
	/** Saves the Failure recovery's agent, model and effort. Resolves null when saved, else the text to show. */
	onSaveRecoveryAgent: (draft: AgentDraft) => Promise<string | null>;
	/** Retries a failed step with another agent (scope "step" or "workflow"). Resolves null when accepted, else the text. */
	onRetryStepWithAgent: (stepId: string, scope: RetryScope, body: RetryStepWithAgentInput) => Promise<string | null>;
	/** Stops the running Failure recovery; the hub settles it as gave up. */
	onAbortRecovery: () => void;
	/**
	 * "Recheck now" on the Quota wait panel: rechecks this workflow's quota wait
	 * (POST …/quota-wait/recheck), refreshes the view and resolves with what came
	 * of it. Never rejects: a failure is an `error` outcome.
	 */
	onRecheckQuotaWait: () => Promise<QuotaRecheckOutcome>;
	/**
	 * Pins images to one of this workflow's text inputs. `stepId` is null for the
	 * conversation context and the step's id for its description / criteria.
	 */
	onAttachImages: (field: AttachmentField, stepId: string | null, files: File[]) => Promise<boolean>;
	onRemoveAttachment: (id: string) => void;
	onOpenTerminal: () => void;
	/** Resolves true only when the hub stored the step, so a refused one keeps the form as it was typed. */
	onAddStep: (input: StepConfigInput, staged?: StagedStepImages) => Promise<boolean>;
	/** Same contract as `onAddStep`. */
	onSaveStep: (id: string, input: StepConfigInput) => Promise<boolean>;
	onRemoveStep: (id: string) => void;
	onAbortStep: (id: string) => void;
	/** The step whose Abort request is in flight, if any (its button reads "Aborting…"). */
	abortingStepId?: string | null;
	/** Re-runs one step now (POST .../run) — e.g. after Abort cleared a stuck queue. */
	onRunStep: (id: string) => void;
	onContinueStep: (id: string) => void;
	/** Opens a terminal on one step's own session (the held step's "Open conversation"). */
	onOpenStepConversation: (id: string) => void;
	/** Inserts a step right after the given one, so it runs next. Resolves to the created step, or null when the server refused it. */
	onAddStepAfter: (afterStepId: string, input: StepConfigInput, staged?: StagedStepImages) => Promise<Step | null>;
	/**
	 * Pushes the run selection to the hub as it stands after a toggle. Without
	 * this the server only learned the selection at Start/Resume/Restart, so a
	 * box unticked mid-run never reached the engine — which then dispatched the
	 * step anyway.
	 */
	onSelectionChange: (stepIds: string[], options?: { allowShrink?: boolean }) => void;
	/** Forces one step's status by hand; never runs the step. */
	onSetStepStatus: (id: string, status: OverridableStepStatus) => void;
	/** Swaps a step with its neighbour, so it runs one place earlier or later. */
	onMoveStep: (id: string, direction: "up" | "down") => void;
	/**
	 * Resolves true when the steps were added, and with the hub's refusal when one
	 * of them asks for more than this workflow has: the form shows it and sends
	 * the request again with `acceptBypassRisk` once the operator agrees.
	 */
	onAddStepsFromTemplate: (templateId: string, acceptBypassRisk: boolean) => Promise<boolean | PrivilegeRefusal>;
	onAddNote: (stepId: string, content: string, theme: StepNoteTheme) => Promise<void>;
	onEditNote: (stepId: string, noteId: string, content: string, theme: StepNoteTheme) => Promise<void>;
	onRemoveNote: (stepId: string, noteId: string) => Promise<void>;
	/** Switch to another workflow — e.g. when a queued step names its workdir blocker. */
	onSelectWorkflow?: (workflowId: string) => void;
	/** Puts this workflow in a Targets milestone (at a 1-based order) or, with null, takes it out. */
	onSaveTargetLink: (milestoneId: string | null, order?: number) => Promise<boolean>;
	/** Opens the Targets tab on a Target, with a milestone expanded. */
	onOpenTarget: (targetId: string, milestoneId?: string) => void;
}): React.JSX.Element {
	// Which steps the next run should dispatch. Seeded from the server's
	// `selected` flag and re-seeded when switching workflows.
	const [selection, setSelection] = useState<Set<string>>(new Set());
	const [opening, setOpening] = useState(false);
	// The rename dialog opened by "Change", next to the title.
	const [renaming, setRenaming] = useState(false);
	const [scheduling, setScheduling] = useState(false);
	const [dockerMounts, setDockerMounts] = useState<string[]>(workflow.dockerMounts);
	const [savingDockerMounts, setSavingDockerMounts] = useState(false);
	// How the steps are drawn: the list, or the canvas. A way of LOOKING at the
	// workflow, not a property of it — so it deliberately survives switching
	// workflows (unlike `renaming` below, which belongs to one workflow).
	const [stepsView, setStepsView] = useState<StepsView>("list");
	// Each step's status as of the previous poll, so a step that FINISHES can be
	// told apart from one that was already finished when we got here — the whole
	// difference between "untick it now" and "untick it forever". A ref, not
	// state: it feeds the next comparison, it is never rendered.
	const seenStatuses = useRef<Map<string, string>>(new Map());
	// Step ids seen on the previous poll — drives `adoptNewlyVisibleSteps` when
	// steps are appended while this workflow stays open (template, MCP, etc.).
	const knownStepIds = useRef<Set<string>>(new Set());
	// False again after every workflow switch; flipped once its steps load so a
	// reload (steps arrive after the first paint) still picks up server selection.
	const selectionSynced = useRef(false);
	const onSelectionChangeRef = useRef(onSelectionChange);
	onSelectionChangeRef.current = onSelectionChange;

	const sectionRef = useRef<HTMLElement>(null);
	const toast = useToast();

	// The hub-owned conversation-context step is split off BEFORE any selection
	// state is computed. It is not work the operator chose, and leaving it in
	// would break all three derived numbers at once: "Select all" could never
	// reach `allSelected` (nothing can check it), `selectedCount` would overstate
	// the run by one, and the count next to "Steps" would disagree with the
	// progress bar, which counts task steps only. It's rendered separately below.
	const contextStep = useMemo(() => steps.find((s) => s.kind === "context") ?? null, [steps]);
	const taskSteps = useMemo(() => steps.filter((s) => s.kind !== "context"), [steps]);
	// What a standalone step inherits. Its own object, rebuilt only when one of
	// the five changes: `workflow` is a new one on every poll, and pickers that
	// re-rendered with it would close the dropdown an operator has open. The
	// effort is undefined on an older hub, and then no picker shows it.
	const { harness, model, permissionMode, sandbox, effort } = workflow;
	const standaloneWorkflow = useMemo<StandaloneWorkflow>(
		() => ({ harness, model, permissionMode, sandbox, ...(effort !== undefined ? { effort } : {}) }),
		[harness, model, permissionMode, sandbox, effort],
	);
	// The standalone step running right now, if any: the Conversation panel says
	// that it isn't what that panel is showing.
	const standaloneRunning = taskSteps.find(
		(s) => s.kind === "standalone" && (s.status === "running" || s.status === "queued"),
	);

	useEffect(() => {
		selectionSynced.current = false;
		// A rename dialog left open belongs to the workflow it was opened from —
		// carrying it into another one would offer that name for this workflow.
		setRenaming(false);
		seenStatuses.current = new Map();
		knownStepIds.current = new Set();
	}, [workflow.id]);

	// The draft follows the saved value, not the array identity: every poll hands
	// back a fresh `workflow.dockerMounts`, and keying on it wiped a path the
	// operator had just picked (and re-ran the reset above) a few seconds later.
	const savedDockerMounts = JSON.stringify(workflow.dockerMounts);
	useEffect(() => {
		setDockerMounts(JSON.parse(savedDockerMounts) as string[]);
	}, [workflow.id, savedDockerMounts]);

	// Seed from the server once per workflow open/reload, when steps first land.
	// On a refresh the detail fetch completes after mount, so seeding only in the
	// workflow-id effect (with steps still []) left every box unchecked while the
	// engine still had the prior selection in the DB.
	useEffect(() => {
		if (taskSteps.length === 0) return;
		const fullyLoaded =
			workflow.progress.total > 0 && taskSteps.length >= workflow.progress.total;
		if (!selectionSynced.current) {
			setSelection(seedSelectionFromSteps(taskSteps));
			seenStatuses.current = new Map();
			knownStepIds.current = new Set(taskSteps.map((s) => s.id));
			selectionSynced.current = true;
			return;
		}
		// Steps can land in more than one poll (or a stale partial row). Re-seed
		// once the list matches progress.total so Start does not send a 1-step run.
		if (fullyLoaded && knownStepIds.current.size < taskSteps.length) {
			setSelection(seedSelectionFromSteps(taskSteps));
			knownStepIds.current = new Set(taskSteps.map((s) => s.id));
		}
	}, [workflow.id, taskSteps, workflow.progress.total]);

	const runInFlight = workflowRunActive(workflow.status, taskSteps);

	// A step that finishes lets go of its checkbox: the selection says what the
	// next run should do, and a step that just succeeded isn't it. Only the
	// pending→done transition does this (see `selectionAfterPoll`), so a finished
	// step the operator re-ticks to run again stays ticked.
	useEffect(() => {
		const previous = seenStatuses.current;
		seenStatuses.current = stepStatuses(taskSteps);
		// Functional form so the rule always reads the checkboxes as they stand
		// right now, and returns the same Set when nothing finished (React then
		// bails out, so the common poll re-renders nothing). Reconcile with the
		// server's `selected` flags for steps the engine still reads, then push
		// when local drifted — otherwise a pending step can look checked while
		// the run has already drained past it.
		setSelection((current) => {
			const afterNew = adoptNewlyVisibleSteps(current, knownStepIds.current, taskSteps);
			const afterAbsorb = absorbServerSelectedPending(afterNew, taskSteps);
			const afterDeselect = selectionAfterPoll(afterAbsorb, previous, taskSteps) as Set<string>;
			const next = reconcileSelectionWithServer(afterDeselect, taskSteps, {
				preserveLocalDuringRun: runInFlight,
			});
			knownStepIds.current = new Set(taskSteps.map((s) => s.id));
			const onServer = serverSelectedIds(taskSteps);
			if (shouldPushSelectionToServer(next, onServer, workflow.status, taskSteps)) {
				onSelectionChangeRef.current([...next], { allowShrink: false });
			}
			if (!setsEqual(next, current)) return next;
			return current;
		});
	}, [taskSteps, runInFlight, workflow.status]);

	// Move focus to the detail pane when a workflow is opened, so keyboard
	// navigation and screen readers land on the workflow's controls instead of
	// staying on the list item that was clicked. Runs only when the workflow
	// changes — the id is stable across the 2s poll, so this never steals focus
	// back while the operator is working in the open workflow.
	//
	// `preventScroll` matters: the pane sits *below* the workflows rail, so a
	// plain `.focus()` scrolled the window down to it — clicking a card appeared
	// to scroll the page to the workflow. Focus still moves (the accessibility
	// point of this effect); the page stays where App put it, at the top.
	useEffect(() => {
		sectionRef.current?.focus({ preventScroll: true });
	}, [workflow.id]);

	// Drop ids of steps that no longer exist so a stale selection can't be sent.
	useEffect(() => {
		setSelection((current) => {
			const live = new Set(taskSteps.map((s) => s.id));
			const next = new Set([...current].filter((id) => live.has(id)));
			return next.size === current.size ? current : next;
		});
	}, [taskSteps]);

	const { can } = usePermissions();
	const canExecute = can("client.workflows.execute");
	const canPause = can("client.workflows.execute", "client.workflows.manage");
	const canManage = can("client.workflows.manage");
	// The reasons the agent controls are off for a missing permission (contract B4, B5). Null = allowed.
	const agentReason = canManage ? null : requires("client.workflows.manage");
	const retryPermissionFor = (scope: RetryScope): string | null =>
		missingPermissionText([
			...(can("client.workflows.steps.edit") ? [] : ["client.workflows.steps.edit"]),
			...(canExecute ? [] : ["client.workflows.execute"]),
			...(scope === "workflow" && !canManage ? ["client.workflows.manage"] : []),
		]);
	// Which agent each step ran with: shown only when more than one agent worked on the workflow (B9).
	const agentsShown = stepAgentsShown(steps);
	const sandboxText =
		workflow.sandbox === "docker" ? `docker · ${workflow.image ?? "default image"}` : "this machine";
	const canCreate = can("client.workflows.create");
	// Scheduling is running work unattended AND managing the workflow (D22), so
	// both are required — `can` answers "any of", hence two calls.
	const canSchedule = canExecute && canManage;
	const schedulePermissionHint = "Requires client.workflows.execute and client.workflows.manage";
	const scheduleMode = scheduleAvailability(workflow);

	// Archived work runs nothing until unarchived (the hub answers 409 `archived`).
	const archived = Boolean(workflow.archivedAt);
	const archivable = isArchivable(workflow);
	// A schedule's armed instance is the NEXT run: it starts by itself at its
	// time, and the hub refuses Start/Resume/Restart/Run step on it (409
	// `scheduled_armed`, D2) — so none of them is offered. It stays editable.
	const scheduledArmed = isArmedInstance(workflow);
	const startAction = scheduledArmed ? null : canExecute && !archived ? startActionFor(workflow.status) : null;
	const running = workflow.status === "running";
	// The server refuses a workflow override while a step still has a callback
	// coming — that callback would write a status over it seconds later.
	const stepInFlight = steps.some((s) => s.status === "running" || s.status === "queued");
	// A Failure recovery is fixing the plan: nothing runs and no step can be
	// changed until it relaunches or gives up (the hub answers 409 meanwhile).
	const recovering = workflow.status === "recovering";
	const recoveryStepId = recovering ? (workflow.recovery?.stepId ?? null) : null;
	const recoveringStep = recoveryStepId ? steps.find((s) => s.id === recoveryStepId) : undefined;
	const stepRecoveryLock: false | true | { stepId: string } = recovering
		? recoveryStepId
			? { stepId: recoveryStepId }
			: true
		: false;
	// A launch deferred for quota (usage protection): the panel above the
	// progress bar, and the deferred step reads "Waiting for quota" in the list
	// and on the canvas. Set while `quota_wait`, and while the operator has it
	// paused (`pausedByOperator`).
	const quotaWait = workflow.quotaWait ?? null;
	const quotaStepId = quotaWaitStepId(workflow);
	const quotaStep = quotaStepId ? taskSteps.find((s) => s.id === quotaStepId) : undefined;
	// Pause is offered on a running workflow and on one waiting for quota (the hub
	// keeps the wait, marked paused by the operator).
	const pausable = running || quotaWaitPausable(workflow);
	const selectedCount = selection.size;
	const allSelected = taskSteps.length > 0 && selectedCount === taskSteps.length;
	const stepsFullyLoaded =
		workflow.progress.total === 0 || taskSteps.length >= workflow.progress.total;

	// Resuming a paused quota wait rechecks the wait itself, whatever is ticked
	// (the hub keeps the wait of a step that was never ticked, e.g. a ▶ run), so
	// an empty selection does not block it.
	const resumesQuotaWait = startAction === "resume" && quotaWait !== null;

	const startLabel = useMemo(() => {
		if (startAction === "resume") return "Resume";
		if (startAction === "restart") return "Start over";
		return "Start";
	}, [startAction]);

	// Both toggles push the resulting selection straight to the hub
	// (`onSelectionChange`), so the engine's idea of what to run is the boxes as
	// they stand NOW — not as they stood at Start. Without the sync, unticking a
	// step mid-run only changed this page, and the engine dispatched the step
	// anyway when the in-flight one finished.
	const toggleStep = (id: string, checked: boolean): void => {
		const next = new Set(selection);
		if (checked) next.add(id);
		else next.delete(id);
		setSelection(next);
		onSelectionChange([...next], { allowShrink: true });
	};

	const toggleAll = (): void => {
		const next: Set<string> = allSelected ? new Set() : new Set(taskSteps.map((s) => s.id));
		setSelection(next);
		onSelectionChange([...next], { allowShrink: true });
	};

	/**
	 * The insert-after-the-gate step stays selected server-side on purpose — its
	 * whole point is that the Continue releasing the gate dispatches it next —
	 * so its box is ticked here to match (and that selection is synced like any
	 * other toggle). Otherwise the first unrelated toggle would push a selection
	 * without it and silently strip the "runs next" the add just promised.
	 */
	const addStepAfter = async (
		afterStepId: string,
		input: StepConfigInput,
		staged?: StagedStepImages,
	): Promise<Step | null> => {
		const created = await onAddStepAfter(afterStepId, input, staged);
		if (created) {
			const next = new Set(selection).add(created.id);
			setSelection(next);
			onSelectionChange([...next], { allowShrink: true });
		}
		return created;
	};

	/**
	 * Pressing go. It dispatches exactly the checked steps — and it switches the
	 * steps to the canvas, because the moment a run starts the question stops
	 * being "what is in this workflow" (which the list answers) and becomes
	 * "where is it now" (which only the canvas does). The toggle above the steps
	 * takes it straight back, and this is the one place the view is chosen for
	 * the operator rather than by them.
	 *
	 * It is a named handler rather than an inline arrow so the Alt/Shift+S
	 * shortcut, which clicks this same button in the DOM, cannot end up doing
	 * something different from a real click.
	 */
	const startRun = (): void => {
		setStepsView("canvas");
		// POST /start is the only writer — a fire-and-forget PUT here can race and
		// shrink the DB selection after the engine already started.
		onStart(stepIdsForStartRunWithServer(taskSteps, selection, allSelected));
	};

	/**
	 * What a click on a canvas card does. The canvas has no controls of its own by
	 * design, so the one thing a card can offer is to take you to where the
	 * controls are: switch back to the list and put that step in the middle of the
	 * screen. The scroll is deferred a frame because the row it targets does not
	 * exist until the list has rendered.
	 */
	const openStepInList = (stepId: string): void => {
		setStepsView("list");
		requestAnimationFrame(() => {
			const row = sectionRef.current?.querySelector<HTMLElement>(`[data-step-id="${CSS.escape(stepId)}"]`);
			row?.scrollIntoView({ behavior: "smooth", block: "center" });
		});
	};

	const handleOpenTerminal = async (): Promise<void> => {
		setOpening(true);
		try {
			await onOpenTerminal();
		} finally {
			setOpening(false);
		}
	};

	return (
		<section ref={sectionRef} className={styles.detail} tabIndex={-1} data-workflow-detail aria-label={`Workflow ${workflow.name}`}>
			<header className={styles.header}>
				{onBack && (
					<button type="button" className={styles.back} onClick={onBack}>
						<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
							<path d="M15 18l-6-6 6-6" />
						</svg>
						Workflows
					</button>
				)}

				<div className={styles.titleRow}>
					<h2 className={styles.title}>{workflow.name}</h2>
					<button
						type="button"
						className={`mono ${styles.workflowId}`}
						onClick={() => {
							void copyText(workflow.id).then((ok) =>
								ok
									? toast.success("Workflow ID copied.")
									: toast.error("Could not copy — select the ID and copy it by hand."),
							);
						}}
						title={`${workflow.id} — click to copy`}
					>
						{workflow.id}
					</button>
					{/* Next to the name, because it edits the name and nothing else —
					    it is not a run control and doesn't belong in that row. */}
					<button
						type="button"
						className={`btn btn--sm btn--ghost ${styles.rename}`}
						onClick={() => setRenaming(true)}
						disabled={busy || !canManage}
						title={canManage ? "Change this workflow's name." : requires("client.workflows.manage")}
					>
						Change
					</button>
					<Badge status={workflow.status} manual={workflow.statusManual} manualAt={workflow.statusManualAt} />
					<ScheduleBadge workflow={workflow} />
					<ArchivedBadge archivedAt={workflow.archivedAt} />
				</div>

				<dl className={styles.facts}>
					<div className={styles.fact}>
						<dt>Agent</dt>
						<dd className="mono">
							<CopyTooltip value={workflow.agentName} label="Agent">
								{workflow.agentName}
							</CopyTooltip>
						</dd>
					</div>
					<div className={styles.fact}>
						<dt>Workdir</dt>
						<dd className="mono">
							<CopyTooltip value={workflow.workdir} label="Workdir">
								{prettyPath(workflow.workdir) || "(unknown)"}
							</CopyTooltip>
						</dd>
					</div>
					<div className={styles.fact}>
						<dt>Sandbox</dt>
						<dd>
							<CopyTooltip value={sandboxText} label="Sandbox">
								{sandboxText}
							</CopyTooltip>
						</dd>
					</div>
					<div className={styles.fact}>
						<dt>Status file</dt>
						<dd className="mono">
							<CopyTooltip value={workflow.mdPath} label="Status file">
								{prettyPath(workflow.mdPath)}
							</CopyTooltip>
						</dd>
					</div>
					<div className={styles.fact}>
						<dt>Updated</dt>
						<dd>{relativeTime(workflow.updatedAt)}</dd>
					</div>
				</dl>

				<TargetFact
					workflow={workflow}
					busy={busy}
					onOpenWorkflow={onSelectWorkflow}
					onOpenTarget={onOpenTarget}
					onSave={onSaveTargetLink}
				/>

				{agentCardShown(workflow) ? (
					<AgentCard
						className={styles.modelBlock}
						workflow={workflow}
						activity={{
							stepRunning: steps.some((step) => step.status === "running" || step.status === "queued"),
							recovering: workflow.status === "recovering",
						}}
						permission={agentReason}
						busy={busy}
						onSetAgent={onSetWorkflowAgent}
						onCancelAgent={onCancelWorkflowAgent}
						onSaveRecovery={onSaveRecoveryAgent}
						onSaveModel={onSaveCardModel}
						onSaveEffort={onSaveCardEffort}
					/>
				) : (
					// An older hub has no agent controls: its model and its recovery's model and level are drawn as they were.
					<>
						<WorkflowModelFact
							className={styles.modelBlock}
							workflow={workflow}
							locked={steps.some((step) => step.status === "running" || step.status === "queued")}
							disabled={busy || !canManage}
							disabledTitle={canManage ? undefined : requires("client.workflows.manage")}
							onSave={onSaveModel}
							onSaveEffort={onSaveEffort}
						/>
						{!workflowHasRecoveryAgent(workflow) && (
							<WorkflowModelFact
								className={styles.modelBlock}
								kind="recovery"
								workflow={workflow}
								locked={
									workflow.status === "recovering" ||
									steps.some((step) => step.status === "running" || step.status === "queued")
								}
								disabled={busy || !canManage}
								disabledTitle={canManage ? undefined : requires("client.workflows.manage")}
								onSave={onSaveRecoveryModel}
								onSaveEffort={onSaveRecoveryEffort}
							/>
						)}
					</>
				)}

				{workflow.sandbox === "docker" && (
					<CollapsibleSection
						title="Docker bind mounts"
						defaultOpen={
							dockerMounts.length > 0 ||
							workflow.defaultDockerMounts.length > 0 ||
							workflow.effectiveDockerMounts.length > 0
						}
						meta={
							workflow.effectiveDockerMounts.length > 0 ? (
								<span className="hint">{workflow.effectiveDockerMounts.length} mounted</span>
							) : undefined
						}
					>
						{workflow.defaultDockerMounts.length > 0 && (
							<p className="hint">
								From Settings: {workflow.defaultDockerMounts.map((mount) => <code key={mount}>{mount}</code>).reduce(
									(prev, curr, index) => (index === 0 ? [curr] : [...prev, ", ", curr]),
									[] as React.ReactNode[],
								)}
							</p>
						)}
						<p className="hint">Workflow-only paths (on top of Settings defaults):</p>
						<DockerMountEditor
							mounts={dockerMounts}
							onChange={setDockerMounts}
							disabled={busy || savingDockerMounts || !canManage}
						/>
						<div className={styles.dockerMountsActions}>
							<button
								type="button"
								className="btn btn--sm btn--primary"
								disabled={busy || savingDockerMounts || !canManage}
								title={canManage ? undefined : requires("client.workflows.manage")}
								onClick={() => {
									void (async () => {
										setSavingDockerMounts(true);
										try {
											await onSaveDockerMounts(dockerMounts);
										} finally {
											setSavingDockerMounts(false);
										}
									})();
								}}
							>
								{savingDockerMounts ? "Saving…" : "Save bind mounts"}
							</button>
							{workflow.effectiveDockerMounts.length > 0 && (
								<span className="hint" title={workflow.effectiveDockerMounts.join("\n")}>
									Effective: {workflow.effectiveDockerMounts.length} path(s) mounted
								</span>
							)}
						</div>
					</CollapsibleSection>
				)}

				{/* A missed `once` waits for the operator (D8) — say so where the run
				    controls are, with the same three choices as the notices banner.
				    Reschedule is the schedule dialog, saved as a reschedule. A
				    server-managed series is decided on the server. */}
				{isMissedOnce(workflow) && scheduleMode.mode !== "readonly" && (
					<div className="msg msg--warn" role="status" data-missed-once>
						<p>
							This run was scheduled for{" "}
							{workflow.schedule?.scheduledFor ? new Date(workflow.schedule.scheduledFor).toLocaleString() : "an earlier time"}{" "}
							and was missed while the hub was offline. Run it now, pick a new time, or dismiss it.
						</p>
						<div className={styles.missedActions}>
							<MissedOnceActions
								canAct={canSchedule}
								actHint={schedulePermissionHint}
								busy={busy}
								onRunNow={onRunMissedNow}
								onReschedule={() => setScheduling(true)}
								onDismiss={onDismissMissed}
							/>
						</div>
					</div>
				)}

				{recovering && (
					<div className={`msg ${styles.recoveryBanner}`} role="status" data-workflow-recovering>
						<p>
							<strong>Failure recovery running.</strong>{" "}
							{recoveringStep ? `Step ${recoveringStep.orderIndex + 1} failed for good; ` : "A step failed for good; "}
							an agent{workflow.recoveryModel ? ` (${workflow.recoveryModel})` : ""} is fixing the plan and will relaunch
							the workflow, or give up. Steps can&rsquo;t be changed or run meanwhile.
						</p>
						{workflow.recovery?.reason && (
							<p className={styles.recoveryReason}>
								<span className={styles.recoveryReasonLabel}>Why it failed:</span> {workflow.recovery.reason}
							</p>
						)}
						{workflow.recovery && workflow.recovery.changes.length > 0 && (
							<ul className={styles.recoveryChanges} aria-label="Plan changes so far">
								{workflow.recovery.changes.map((change, i) => (
									<li key={i}>{change}</li>
								))}
							</ul>
						)}
						<div className={styles.recoveryActions}>
							<button
								type="button"
								className="btn btn--sm btn--danger"
								onClick={onAbortRecovery}
								disabled={busy || !canExecute}
								title={
									canExecute
										? "Stop the recovery agent. The recovery ends as gave up: the step stays failed and the workflow failed."
										: requires("client.workflows.execute")
								}
								data-abort-recovery
							>
								Stop recovery
							</button>
						</div>
					</div>
				)}

				{quotaWait && (
					<QuotaWaitPanel
						wait={quotaWait}
						stepNumber={quotaStep ? quotaStep.orderIndex + 1 : null}
						canRecheck={canExecute && !archived}
						recheckDisabledTitle={canExecute ? undefined : requires("client.workflows.execute")}
						onRecheck={onRecheckQuotaWait}
						pause={{
							disabled: !pausable || busy || !canPause,
							title: canPause ? PAUSE_QUOTA_WAIT_TITLE : requires("client.workflows.execute", "client.workflows.manage"),
							onClick: onStop,
						}}
						resume={{
							// The workflow's own Resume (the button below reads the same): no
							// selection needed, the hub rechecks the held wait itself.
							disabled: !resumesQuotaWait || busy || !stepsFullyLoaded,
							title: !canExecute
								? requires("client.workflows.execute")
								: startAction !== "resume"
									? "Not paused."
									: RESUME_QUOTA_WAIT_TITLE,
							onClick: startRun,
						}}
					/>
				)}

				<div className={styles.progressRow}>
					<ProgressBar progress={workflow.progress} running={running} />
					<span className={styles.progressText}>
						{workflow.progress.done}/{workflow.progress.total} steps · {workflow.progress.pct}%
					</span>
				</div>

				<div className={styles.controls}>
					{/* data-start-workflow is the stable hook the Alt/Shift+S shortcut
					    clicks (CSS Module class names are hashed, so they can't be
					    querySelector'd) — see lib/startShortcut.ts. It sits on the button
					    whatever its label reads: it's the one run control, and `disabled`
					    below is already the whole answer to "can this be started now?". */}
					<button
						type="button"
						className="btn btn--primary"
						onClick={startRun}
						disabled={!startAction || busy || (selectedCount === 0 && !resumesQuotaWait) || !stepsFullyLoaded}
						data-start-workflow
						title={
							!canExecute
								? "Requires client.workflows.execute"
								: scheduledArmed
									? SCHEDULED_ARMED_TITLE
									: archived
									? "This workflow is archived — unarchive it to run it again."
									: !startAction
									? workflow.status === "waiting"
										? "A step is waiting for your review — Continue it to carry on, or Abort it to stop here."
										: recovering
											? "A Failure recovery is fixing the plan. It relaunches the workflow itself, or gives up."
											: workflow.status === "quota_wait"
												? "Waiting for quota: the deferred step runs by itself once the account's quota allows it."
												: "Already running."
									: !stepsFullyLoaded
										? "Loading steps — wait until every step is listed before starting."
										: resumesQuotaWait
											? RESUME_QUOTA_WAIT_TITLE
											: selectedCount === 0
												? "Select at least one step to run."
												: `${startLabel} the ${selectedCount} selected step${selectedCount === 1 ? "" : "s"}. Alt/Shift+S presses this button.`
						}
					>
						{startLabel}
						{selectedCount > 0 && startAction && <span className={styles.countPill}>{selectedCount}</span>}
					</button>

					<button
						type="button"
						className="btn"
						onClick={onStop}
						disabled={!pausable || busy || !canPause}
						title={
							!canPause
								? requires("client.workflows.execute", "client.workflows.manage")
								: quotaWaitPausable(workflow)
									? PAUSE_QUOTA_WAIT_TITLE
									: "Stops dispatching further steps. The step already in flight finishes on its own."
						}
					>
						Stop
					</button>

					{/* Beside the run controls, because it's how you get a second run of
					    this same work without retyping it — but it dispatches nothing,
					    and it doesn't even copy on click: it opens the new-workflow form
					    seeded from this workflow, so the copy is configured before it
					    exists rather than fixed up afterwards. */}
					<button
						type="button"
						className={`btn ${styles.clone}`}
						onClick={onClone}
						disabled={busy || !canCreate}
						title={
							canCreate
								? "Copy this workflow — all of its steps, in order, and its context — into a new one. Opens the new-workflow form seeded from this workflow, so the copy's name, directory, agent and permissions can be changed before it is created."
								: requires("client.workflows.create")
						}
					>
						Clone
					</button>

					{/* Opens the schedule dialog: create, edit or cancel a schedule — or,
					    for a series the server manages, see it read-only. Disabled only
					    where the dialog would have nothing to offer: an adopted
					    conversation can never be scheduled (D23). */}
					<button
						type="button"
						className="btn"
						onClick={() => setScheduling(true)}
						disabled={
							busy ||
							Boolean(workflow.adoptedSessionId) ||
							(!canSchedule && scheduleMode.mode !== "readonly")
						}
						title={
							workflow.adoptedSessionId
								? "This workflow continues an adopted conversation, so it can't be scheduled — every scheduled run is a clone, and a clone can't continue that conversation."
								: scheduleMode.mode === "readonly"
									? "See this workflow's schedule. It is managed by the server."
									: !canSchedule
										? schedulePermissionHint
										: hasLiveSchedule(workflow)
											? "Change or cancel this workflow's schedule."
											: "Run this workflow on a schedule: once, daily or weekly."
						}
						data-schedule-workflow
					>
						{hasLiveSchedule(workflow) ? "Edit schedule" : "Schedule"}
					</button>

					{/* Says what really happened when the engine's verdict is wrong.
					    Deliberately NOT a run control: it dispatches nothing, and it's a
					    picker rather than four buttons so the run controls stay the
					    obvious thing to press — and so it's one target on a phone. */}
					<select
						className={`select ${styles.statusSelect}`}
						value=""
						disabled={busy || stepInFlight || recovering || !canManage}
						aria-label="Set this workflow's status by hand"
						title={
							!canManage
								? requires("client.workflows.manage")
								: recovering
									? "A Failure recovery is running — stop it first, or wait until it relaunches or gives up."
									: stepInFlight
									? "A step is still in flight — stop or abort it first."
									: "Correct the status by hand when a step really succeeded but was recorded as failed. Nothing is run."
						}
						onChange={(ev) => {
							const next = ev.target.value as OverridableWorkflowStatus | "";
							ev.target.value = "";
							if (next) onSetStatus(next);
						}}
					>
						<option value="">Set status…</option>
						{OVERRIDABLE_WORKFLOW_STATUSES.filter((s) => s !== workflow.status).map((s) => (
							<option key={s} value={s}>
								Mark {s}
							</option>
						))}
					</select>

					<div className={styles.controlsSpacer} />

					{/* Filing finished work away, not a run control — so it sits with
					    Delete, on the far side of the spacer. Archive only takes
					    completed/failed workflows (the hub's `not_archivable` rule), so
					    it's disabled with the reason on anything else. */}
					{archived ? (
						<button
							type="button"
							className="btn"
							onClick={onUnarchive}
							disabled={busy || !canManage}
							title={
								canManage
									? "Bring this workflow back into the list so it can run again."
									: requires("client.workflows.manage")
							}
							data-unarchive-workflow
						>
							Unarchive
						</button>
					) : (
						<button
							type="button"
							className="btn"
							onClick={onArchive}
							disabled={busy || !canManage || !archivable}
							title={
								!canManage
									? requires("client.workflows.manage")
									: !archivable
										? "Only completed or failed workflows can be archived."
										: "Hide this workflow from the list. It can't run until it's unarchived; the Archived filter shows it."
							}
							data-archive-workflow
						>
							Archive
						</button>
					)}

					<button
						type="button"
						className={`btn btn--danger ${styles.delete}`}
						onClick={onDelete}
						disabled={busy || !canManage}
						title={canManage ? undefined : requires("client.workflows.manage")}
					>
						Delete
					</button>
				</div>
			</header>

			{/* One column, in the order the work actually reads: the context the
			    conversation starts from, the steps that run, then the session those
			    steps produced. */}
			<div className={styles.body}>
				<ContextPanel
					workflow={workflow}
					onSave={onSaveContext}
					onAttach={(files) => onAttachImages("context", null, files)}
					onRemoveAttachment={onRemoveAttachment}
				/>
				{showTcpCatalog && <TcpPanel workflow={workflow} tcps={tcps} onSave={onSaveTcps} />}
				{showRciCatalog && (
					<RciPanel workflow={workflow} resourceSets={resourceSets} onSave={onSaveResources} />
				)}

				<div className={styles.stepsSection}>
					<div className={styles.stepsHead}>
						<h3 className={styles.sectionTitle}>
							Steps
							{taskSteps.length > 0 && <span className={styles.count}>{taskSteps.length}</span>}
						</h3>

						<div className={styles.stepsHeadActions}>
							{/* Two renderings of the same steps, so the toggle is a segmented
							    control rather than two buttons: it's one choice with one
							    answer, and the pressed half says which. "Select all" belongs
							    to the list alone — the canvas has no checkboxes to tick. */}
							<div className={styles.viewToggle} role="group" aria-label="How to show the steps">
								{(["list", "canvas"] as const).map((mode) => (
									<button
										key={mode}
										type="button"
										className={`${styles.viewToggleBtn} ${stepsView === mode ? styles.viewToggleBtnOn : ""}`}
										onClick={() => setStepsView(mode)}
										aria-pressed={stepsView === mode}
										data-steps-view={mode}
										title={
											mode === "list"
												? "The step list — everything about a workflow is edited here."
												: "The canvas: the same steps as cards wired by arrows, with a circle on each judged step. A view only; nothing is edited here."
										}
									>
										{mode === "list" ? "List" : "Canvas"}
									</button>
								))}
							</div>

							{taskSteps.length > 0 && stepsView === "list" && (
								<button
									type="button"
									className="btn btn--sm btn--ghost"
									onClick={toggleAll}
									disabled={!canManage}
									title={canManage ? undefined : requires("client.workflows.manage")}
								>
									{allSelected ? "Deselect all" : "Select all"}
								</button>
							)}
						</div>
					</div>

					{/* The canvas replaces the list rather than sitting beside it: they are
					    the same steps, and two copies on one page would leave "which one do
					    I act on?" to be worked out every time. Only the list is an editor,
					    which is why the add-step form goes with it. */}
					{stepsView === "canvas" ? (
						<WorkflowCanvas
							steps={steps}
							selectedIds={selection}
							onOpenStep={openStepInList}
							recoveringStepId={recoveryStepId}
							quotaWaitStepId={quotaStepId}
						/>
					) : (
						<>
						{/* Pinned above the numbered list, not inside it: it runs before step 1
						    but it isn't step 0, and putting it in the <ol> would number it. */}
						{/* The context step is outside the ordering — it never moves and nothing
						    moves past it — so its arrows are rendered dead (canMove* false), and
						    StepItem drops them entirely for a `context` step anyway. */}
						{contextStep && (
							<ul className={styles.steps}>
								<StepItem
									key={contextStep.id}
									step={contextStep}
									workflow={standaloneWorkflow}
									selected={false}
									onToggleSelected={toggleStep}
									onSave={onSaveStep}
									onRemove={onRemoveStep}
									onAbort={onAbortStep}
									aborting={abortingStepId === contextStep.id}
									onRunStep={onRunStep}
									onContinue={onContinueStep}
									onOpenConversation={onOpenStepConversation}
									onAddStepAfter={addStepAfter}
									onSetStatus={onSetStepStatus}
									onMove={onMoveStep}
									canMoveUp={false}
									canMoveDown={false}
									onAttachImages={onAttachImages}
									onRemoveAttachment={onRemoveAttachment}
									onAddNote={onAddNote}
									onEditNote={onEditNote}
									onRemoveNote={onRemoveNote}
									onSelectWorkflow={onSelectWorkflow}
									archived={archived}
									scheduledArmed={scheduledArmed}
									workflowRecovering={stepRecoveryLock}
									quotaWaitStepId={quotaStepId}
									quotaWaitPaused={quotaWait?.pausedByOperator ?? false}
									busy={busy}
								/>
							</ul>
						)}

						{taskSteps.length === 0 ? (
							<EmptyState
								title="No steps yet"
								description="Add the first task for this workflow's agent, or seed it from a template."
							/>
						) : (
							<ol className={styles.steps}>
								{/* `taskSteps`, not `steps`: the context step isn't in the ordering,
								    so it must not count as step 1's neighbour when deciding whether
								    the ↑ is live — see canMoveStep. */}
								{taskSteps.map((step, i) => (
									<StepItem
										key={step.id}
										step={step}
										agentLine={agentsShown ? stepAgentLine(step.ranWith) : null}
										retryWithAgent={{
											permissionFor: retryPermissionFor,
											onRetry: (scope, body) => onRetryStepWithAgent(step.id, scope, body),
										}}
										workflow={standaloneWorkflow}
										selected={selection.has(step.id)}
										onToggleSelected={toggleStep}
										onSave={onSaveStep}
										onRemove={onRemoveStep}
										onAbort={onAbortStep}
									aborting={abortingStepId === step.id}
										onRunStep={onRunStep}
										onContinue={onContinueStep}
										onOpenConversation={onOpenStepConversation}
										onAddStepAfter={addStepAfter}
										onSetStatus={onSetStepStatus}
										onMove={onMoveStep}
										canMoveUp={canMoveStep(taskSteps, i, "up")}
										canMoveDown={canMoveStep(taskSteps, i, "down")}
										onAttachImages={onAttachImages}
										onRemoveAttachment={onRemoveAttachment}
										onAddNote={onAddNote}
										onEditNote={onEditNote}
										onRemoveNote={onRemoveNote}
										onSelectWorkflow={onSelectWorkflow}
										archived={archived}
										scheduledArmed={scheduledArmed}
										workflowRecovering={stepRecoveryLock}
										quotaWaitStepId={quotaStepId}
										quotaWaitPaused={quotaWait?.pausedByOperator ?? false}
										busy={busy}
									/>
								))}
							</ol>
						)}

						<AddStepForm
							workflow={standaloneWorkflow}
							templates={templates}
							onAdd={onAddStep}
							onAddFromTemplate={onAddStepsFromTemplate}
							sandboxed={workflow.sandbox === "docker"}
							locked={recovering}
						/>
						</>
					)}

					{/* No token readout here: the Conversation panel below already carries it,
					    and this page had ended up printing the same context bar and the same
					    "n turns · in · out" line twice, one right above the other. The numbers
					    belong to the session, so they are stated once, where the session is. */}
				</div>

				<SeriesPanel workflow={workflow} />

				<SessionPanel
					info={sessionInfo}
					adoptedSessionId={workflow.adoptedSessionId}
					canOpen={Boolean(sessionInfo?.sessionId ?? workflow.lastSessionId)}
					onOpenTerminal={() => void handleOpenTerminal()}
					opening={opening}
					standaloneStep={standaloneRunning ? standaloneRunning.orderIndex + 1 : null}
				/>
			</div>

			<ScheduleModal
				open={scheduling}
				workflow={workflow}
				steps={steps}
				canSchedule={canSchedule}
				permissionHint={schedulePermissionHint}
				onClose={() => setScheduling(false)}
				onSave={onSaveSchedule}
				onCancelSchedule={onCancelSchedule}
			/>

			<RenameWorkflowModal
				open={renaming}
				name={workflow.name}
				onClose={() => setRenaming(false)}
				onSave={onRename}
			/>
		</section>
	);
}

/**
 * Adding steps, either by hand or by appending a template's. Collapsed by
 * default so it doesn't compete with the step list; the template path reports
 * how many steps were added — always the template's full list, since appending
 * the same template twice is a legitimate way to queue a second round.
 */
// Memoised on purpose: the 2s poll re-renders the whole detail pane, and React
// re-applies a controlled <select>'s value (option.selected) on every commit.
// Chrome dismisses an open native dropdown when that happens, so the list
// closed itself before a template could be picked. With stable props (templates
// only change through the UI) the commit never reaches the element.
const TemplatePicker = memo(function TemplatePicker({
	templates,
	value,
	onChange,
}: {
	templates: Template[];
	value: string;
	onChange: (templateId: string) => void;
}): React.JSX.Element {
	return (
		<select id="add-from-template" className="select" value={value} onChange={(ev) => onChange(ev.target.value)}>
			<option value="">Choose a template…</option>
			{templates.map((template) => (
				<option key={template.id} value={template.id} disabled={!isUsableCopy(template)}>
					{templateOptionLabel(template)}
				</option>
			))}
		</select>
	);
});

function AddStepForm({
	workflow,
	templates,
	onAdd,
	onAddFromTemplate,
	sandboxed,
	locked = false,
}: {
	/** What a standalone step inherits from. */
	workflow: StandaloneWorkflow;
	templates: Template[];
	onAdd: (input: StepConfigInput, staged?: StagedStepImages) => Promise<boolean>;
	onAddFromTemplate: (templateId: string, acceptBypassRisk: boolean) => Promise<boolean | PrivilegeRefusal>;
	/** A docker-sandboxed workflow cannot run command steps in this version (docs/pipelines.md, "Where a pipeline runs"). */
	sandboxed: boolean;
	/** A Failure recovery is running: the hub refuses new steps from the operator until it ends. */
	locked?: boolean;
}): React.JSX.Element {
	// Images picked before the step exists; uploaded by the caller once it does.
	const staged = useStagedImages("new-step");
	const [open, setOpen] = useState(false);
	const [description, setDescription] = useState("");
	const [criteria, setCriteria] = useState("");
	const [manualReview, setManualReview] = useState(false);
	// Default ON — the behaviour every step had before this toggle existed.
	const [useSubagent, setUseSubagent] = useState(true);
	const [maxRetries, setMaxRetries] = useState("0");
	const [interval, setInterval] = useState("0");
	// Failure recovery: off by default, with a budget of one recovery once on.
	const [recoverOnFailure, setRecoverOnFailure] = useState(false);
	const [maxRecoveries, setMaxRecoveries] = useState("1");
	const [templateId, setTemplateId] = useState("");
	// The hub refused to append the chosen template: one of its standalone steps
	// asks for more than this workflow has. Kept until the operator agrees to it
	// or picks another template.
	const [templateRefusal, setTemplateRefusal] = useState<PrivilegeRefusal | null>(null);
	const [acceptTemplateRisk, setAcceptTemplateRisk] = useState(false);
	const [saving, setSaving] = useState(false);
	// Agent, command or standalone. A command step runs a pipeline on the host; it
	// has no criteria and no subagent, so those fields are hidden while it is
	// selected. A standalone step has no subagent either, and four settings of
	// its own.
	const [kind, setKind] = useState<StepFormKind>("agent");
	const [standalone, setStandalone] = useState<StandaloneSettings>(INHERIT_ALL);
	const [acceptRisk, setAcceptRisk] = useState(false);
	const [pipelineId, setPipelineId] = useState("");
	const [pipelineInputs, setPipelineInputs] = useState<Record<string, string>>({});
	const [commandReady, setCommandReady] = useState(false);
	const [onSuccessTask, setOnSuccessTask] = useState("");
	const [onFailureTask, setOnFailureTask] = useState("");
	const isCommand = kind === "command";
	const isStandalone = kind === "standalone";
	const confirmed = !isStandalone || standaloneConfirmed(standalone, workflow, acceptRisk);
	const { can } = usePermissions();
	const canAdd = can("client.workflows.steps.add");

	const intervalEnabled = (parseInt(maxRetries, 10) || 0) > 1;

	const reset = (): void => {
		setKind("agent");
		setStandalone(INHERIT_ALL);
		setAcceptRisk(false);
		setPipelineId("");
		setPipelineInputs({});
		setOnSuccessTask("");
		setOnFailureTask("");
		setDescription("");
		setCriteria("");
		setManualReview(false);
		setUseSubagent(true);
		setMaxRetries("0");
		setInterval("0");
		setRecoverOnFailure(false);
		setMaxRecoveries("1");
		staged.reset();
	};

	const submit = async (ev: React.FormEvent): Promise<void> => {
		ev.preventDefault();
		const trimmed = description.trim();
		if (saving) return;
		if (isCommand) {
			if (!pipelineId || !commandReady) return;
		} else if (!trimmed || !confirmed) {
			return;
		}
		setSaving(true);
		try {
			const retries = Math.max(0, parseInt(maxRetries, 10) || 0);
			const retryInterval = intervalEnabled ? Math.max(0, parseInt(interval, 10) || 0) : 0;
			// Always sent (agent and command steps alike), like the other toggles.
			const recovery = { recoverOnFailure, maxRecoveries: parseMaxRecoveries(maxRecoveries) };
			const added = await onAdd(
				isCommand
					? {
							kind: "command",
							pipelineId,
							// Only the inputs the operator filled in; the rest take the pipeline's defaults.
							pipelineInputs: Object.fromEntries(Object.entries(pipelineInputs).filter(([, v]) => v !== "")),
							onSuccessTask: onSuccessTask.trim() || null,
							onFailureTask: onFailureTask.trim() || null,
							// Empty means "use the pipeline's name", which the hub generates.
							description: trimmed,
							manualReview,
							// A command step is never a subagent step: the hub refuses useSubagent: true.
							useSubagent: false,
							maxRetries: retries,
							retryIntervalSeconds: retryInterval,
							...recovery,
						}
					: {
							description: trimmed,
							acceptanceCriteria: criteria.trim(),
							manualReview,
							useSubagent,
							maxRetries: retries,
							retryIntervalSeconds: retryInterval,
							...recovery,
							// Last, because a standalone step's kind and subagent flag win.
							...(isStandalone ? standaloneInput(standalone, workflow, acceptRisk) : {}),
						},
				staged.staged,
			);
			if (added) reset();
		} finally {
			setSaving(false);
		}
	};

	// A refusal is about one template: choosing another one drops it, and with it
	// whatever was agreed to. Stable, because the picker is memoised.
	const pickTemplate = useCallback((id: string): void => {
		setTemplateId(id);
		setTemplateRefusal(null);
		setAcceptTemplateRisk(false);
	}, []);

	const applyTemplate = async (): Promise<void> => {
		if (!templateId || saving) return;
		setSaving(true);
		try {
			const outcome = await onAddFromTemplate(templateId, acceptTemplateRisk);
			if (outcome === true) pickTemplate("");
			else if (outcome !== false) {
				setTemplateRefusal(outcome);
				setAcceptTemplateRisk(false);
			}
		} finally {
			setSaving(false);
		}
	};

	if (!open) {
		return (
			<button
				type="button"
				className={styles.addTrigger}
				onClick={() => setOpen(true)}
				disabled={!canAdd || locked}
				title={
					!canAdd
						? requires("client.workflows.steps.add")
						: locked
							? "A Failure recovery is running. Add steps once it relaunches the workflow or gives up."
							: undefined
				}
			>
				<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
					<path d="M12 5v14M5 12h14" />
				</svg>
				Add step
			</button>
		);
	}

	return (
		<div className={styles.addForm}>
			<form onSubmit={submit} className={styles.addFormInner}>
				<StepKindToggle
					value={kind}
					onChange={setKind}
					commandBlocked={
						sandboxed ? "Command steps run on the host only. This workflow runs in a docker sandbox." : undefined
					}
					disabled={saving}
				/>
				{isCommand && sandboxed && (
					<p className="hint">
						Command steps run on the host only, and this workflow runs in a docker sandbox. Use an agent step here.
					</p>
				)}
				{isStandalone && (
					<StandaloneStepFields
						value={standalone}
						onChange={setStandalone}
						workflow={workflow}
						accepted={acceptRisk}
						onAccepted={setAcceptRisk}
						disabled={saving}
					/>
				)}
				{isCommand && (
					<CommandStepFields
						pipelineId={pipelineId}
						onPipelineId={(id) => {
							setPipelineId(id);
							setPipelineInputs({});
						}}
						inputs={pipelineInputs}
						onInputs={setPipelineInputs}
						onReady={setCommandReady}
						disabled={saving}
					/>
				)}
				<div className="field">
					<label className="label" htmlFor="new-step-desc">
						{isCommand ? "Step name (optional)" : "Task description"}
					</label>
					<ExpandableTextarea
						id="new-step-desc"
						value={description}
						placeholder={
							isCommand
								? "Leave empty to use the pipeline's name"
								: isStandalone
									? "What the agent should do. It can't see the chat, so say everything it needs…"
									: "What the agent should do in this step…"
						}
						onChange={setDescription}
						expandTitle="Edit task description"
						attachments={staged.attachmentsFor("description")}
						required={!isCommand}
						autoFocus={!isCommand}
					/>
				</div>

				{isCommand && (
					<BranchAgentFields
						onSuccessTask={onSuccessTask}
						onOnSuccessTask={setOnSuccessTask}
						onFailureTask={onFailureTask}
						onOnFailureTask={setOnFailureTask}
						disabled={saving}
						idPrefix="new-step"
					/>
				)}

				{!isCommand && (
				<div className="field">
					<label className="label" htmlFor="new-step-criteria">
						Acceptance criteria
					</label>
					<ExpandableTextarea
						id="new-step-criteria"
						value={criteria}
						placeholder="Optional — what a good result must satisfy. Empty = no judge."
						onChange={setCriteria}
						expandTitle="Edit acceptance criteria"
						attachments={staged.attachmentsFor("acceptance")}
					/>
					<p className="hint">
						If set, the agent self-evaluates its result after running and re-runs the step on a reject, up to the
						retry budget.
					</p>
				</div>

				)}

				<div className={styles.gateRow}>
					<div className={styles.gateText}>
						<span className="label">Manual review</span>
						<p className="hint" id="new-step-review-hint">
							The workflow stops after this step and waits for you: it's marked <em>waiting</em> until you press
							Continue on it, and no further step runs meanwhile.
						</p>
					</div>
					<Switch
						checked={manualReview}
						onChange={setManualReview}
						label="Manual review"
						describedBy="new-step-review-hint"
						disabled={saving}
					/>
				</div>

				{kind === "agent" && (
				<div className={styles.gateRow}>
					<div className={styles.gateText}>
						<span className="label">Use subagent</span>
						<p className="hint" id="new-step-subagent-hint">
							On: the agent delegates this step to a subagent (the Task tool), so the shared session only keeps its
							summary. Off: it solves the step itself, inline in the conversation.
						</p>
					</div>
					<Switch
						checked={useSubagent}
						onChange={setUseSubagent}
						label="Use subagent"
						describedBy="new-step-subagent-hint"
						disabled={saving}
					/>
				</div>

				)}

				<div className={styles.addGrid}>
					<div className="field">
						<label className="label" htmlFor="new-step-retries">
							Max retries
						</label>
						<input
							id="new-step-retries"
							type="number"
							className="input"
							min={0}
							step={1}
							value={maxRetries}
							onChange={(ev) => setMaxRetries(ev.target.value)}
						/>
					</div>
					<div className="field">
						<label className="label" htmlFor="new-step-interval">
							Interval (s)
						</label>
						<input
							id="new-step-interval"
							type="number"
							className="input"
							min={0}
							step={1}
							value={intervalEnabled ? interval : "0"}
							disabled={!intervalEnabled}
							onChange={(ev) => setInterval(ev.target.value)}
							title="Seconds to wait before each re-run after a judge reject. Only editable with more than one retry."
						/>
					</div>
				</div>

				<RecoveryFields
					recoverOnFailure={recoverOnFailure}
					onRecoverOnFailure={setRecoverOnFailure}
					maxRecoveries={maxRecoveries}
					onMaxRecoveries={setMaxRecoveries}
					disabled={saving}
				/>

				<div className={styles.addActions}>
					<button
						type="submit"
						className="btn btn--primary btn--sm"
						disabled={
							saving ||
							!canAdd ||
							locked ||
							!confirmed ||
							(isCommand ? !pipelineId || !commandReady : description.trim() === "")
						}
						title={
							!canAdd
								? requires("client.workflows.steps.add")
								: !confirmed
									? "Confirm the warning about this step's settings first."
									: undefined
						}
					>
						{saving ? "Adding…" : "Add step"}
					</button>
					<button
						type="button"
						className="btn btn--sm"
						onClick={() => {
							reset();
							setOpen(false);
						}}
						disabled={saving}
					>
						Cancel
					</button>
				</div>
			</form>

			{templates.length > 0 && (
				<div className={styles.templateRow}>
					<label className="label" htmlFor="add-from-template">
						Or append a template's steps
					</label>
					<div className={styles.templateControls}>
						<TemplatePicker templates={templates} value={templateId} onChange={pickTemplate} />
						<button
							type="button"
							className="btn btn--sm"
							onClick={() => void applyTemplate()}
							disabled={!templateId || saving || !canAdd || (templateRefusal !== null && !acceptTemplateRisk)}
							title={
								!canAdd
									? requires("client.workflows.steps.add")
									: templateRefusal !== null && !acceptTemplateRisk
										? "Confirm the warning below first."
										: undefined
							}
						>
							Append
						</button>
					</div>
					{templateRefusal && (
						<PrivilegeConfirm
							title="The hub didn't add these steps: one asks for more than this workflow allows"
							reasons={[templateRefusal.message]}
							accepted={acceptTemplateRisk}
							onAccepted={setAcceptTemplateRisk}
							acceptLabel="Append the template's steps anyway."
							disabled={saving}
							reveal
						/>
					)}
					<p className="hint">All of the template's steps are appended, even ones already in this workflow.</p>
				</div>
			)}
		</div>
	);
}

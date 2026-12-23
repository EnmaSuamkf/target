import { memo } from "react";
import type { StandaloneSettings } from "../api/types.ts";
import { STANDALONE_PERMISSION_MODES } from "../api/types.ts";
import { Field } from "../components/Field.tsx";
import { PrivilegeConfirm } from "../components/PrivilegeConfirm.tsx";
import { useHostCapabilities } from "../hooks/useHostCapabilities.ts";
import { effortControl, effortLevels, effortOptions, hubHasEfforts } from "../lib/effort.ts";
import {
	effectiveRunner,
	escalationWarnings,
	inheritedLabels,
	keepStandaloneEffort,
	modelChoices,
	notInheritedEffortNote,
	notInheritedModelNote,
	permissionDescription,
	permissionLabel,
	runnerLabel,
	sandboxLabel,
	STANDALONE_HELP,
	withStandaloneSetting,
	type StandaloneWorkflow,
} from "../lib/standalone.ts";
import styles from "./StandaloneStepFields.module.css";

interface Choice {
	value: string;
	label: string;
}

/**
 * `choices` with the stored value kept as an option when the list doesn't have
 * it (an agent since uninstalled, a model since disabled in Settings, a
 * template written on another machine). Without it the picker would show the
 * first option, i.e. a setting the step doesn't have.
 */
function keeping(choices: Choice[], stored: string | null, label: string): Choice[] {
	if (stored === null || choices.some((c) => c.value === stored)) return choices;
	return [{ value: stored, label }, ...choices];
}

/**
 * The settings only a standalone step has: which agent runs it, on which model,
 * with which permissions and where. Shared by every form a step is written in —
 * the add-step form and dialog, the step editor and the template editor — so
 * the four can't drift.
 *
 * The Effort sits beside the Model, with the levels GET /api/runners returns
 * for the agent the step runs on; an agent that takes its effort in the model
 * id gets a line saying so instead. An older hub returns no levels, and then
 * there is no Effort picker and the step's settings never carry one.
 *
 * Every picker starts at what the workflow has right now, marked as inherited.
 * Only what can run here is offered: agents that are installed,
 * sandboxes that work, and the models Settings has enabled for the agent the
 * step runs on, which is why changing the agent changes that list.
 *
 * A choice that lets the step do more than its workflow warns and asks before
 * the form can be sent (`PrivilegeConfirm`). A template has no workflow yet, so
 * there nothing is known to compare with: the question comes up when the
 * template is used.
 *
 * Memoised for the same reason as `TemplatePicker` in WorkflowDetail: the 2 s
 * poll re-renders the page, and React re-applies a controlled `<select>`'s value
 * on every commit, which closes the dropdown an operator has open. So `value`,
 * `workflow` and the callbacks have to be stable between changes.
 */
export const StandaloneStepFields = memo(function StandaloneStepFields({
	value,
	onChange,
	workflow,
	accepted = false,
	onAccepted,
	disabled = false,
}: {
	value: StandaloneSettings;
	onChange: (next: StandaloneSettings) => void;
	/** What the step inherits from; null in the template editor, where there is no workflow yet. */
	workflow: StandaloneWorkflow | null;
	/** Whether the operator agreed to a choice that asks for more than the workflow has. */
	accepted?: boolean;
	onAccepted?: ((accepted: boolean) => void) | undefined;
	disabled?: boolean;
}): React.JSX.Element {
	const host = useHostCapabilities();
	const inherited = inheritedLabels(value, workflow);
	const runner = effectiveRunner(value, workflow);
	const warnings = escalationWarnings(value, workflow);

	// A level belongs to an agent: a new agent without it clears it.
	const keepingEffort = (changed: StandaloneSettings, field: keyof StandaloneSettings): StandaloneSettings =>
		field === "standaloneRunner"
			? keepStandaloneEffort(changed, effortLevels(host.runners, effectiveRunner(changed, workflow)))
			: changed;

	const set = (field: keyof StandaloneSettings, next: string): void => {
		// What was agreed to was the previous choice.
		onAccepted?.(false);
		onChange(keepingEffort(withStandaloneSetting(value, field, next), field));
	};

	const agents = keeping(
		(host.runners ?? []).filter((r) => r.installed).map((r) => ({ value: r.id, label: runnerLabel(r.id) })),
		value.standaloneRunner,
		`${runnerLabel(value.standaloneRunner)}${host.runners ? " (not installed here)" : ""}`,
	);
	const models = keeping(
		modelChoices(value, workflow, host.models).map((m) => ({
			value: m.id,
			label: m.label === m.id ? m.id : `${m.label} (${m.id})`,
		})),
		value.standaloneModel,
		`${value.standaloneModel}${host.models ? " (not enabled in Settings)" : ""}`,
	);
	// Nothing about effort before the hub has answered, nor from an older hub.
	const efforts = hubHasEfforts(host.runners);
	const levels = effortLevels(host.runners, runner);
	const effort = runner === null ? null : effortControl(levels, runner);
	const effortChoices = effortOptions(effort?.kind === "picker" ? effort.levels : [], value.standaloneEffort ?? "").map((level) => ({
		value: level,
		label: level,
	}));
	const effortHint =
		runner === null
			? "Choose an agent to pick one of its levels."
			: [`How much ${runnerLabel(runner)} reasons.`, notInheritedEffortNote(value, workflow)].filter(Boolean).join(" ");
	const modes = STANDALONE_PERMISSION_MODES.map((mode) => ({ value: mode, label: permissionLabel(mode) }));
	const sandboxes = keeping(
		(host.sandboxes ?? []).filter((s) => s.available).map((s) => ({ value: s.id, label: sandboxLabel(s.id) })),
		value.standaloneSandbox,
		`${sandboxLabel(value.standaloneSandbox)}${host.sandboxes ? " (not available here)" : ""}`,
	);

	const modelHint = host.modelsFailed
		? "Couldn't load the models. The step can still use the inherited one."
		: host.models === null
			? "Loading the models…"
			: runner === null
				? "Choose an agent to pick one of its models."
				: [`Models enabled in Settings for ${runnerLabel(runner)}.`, notInheritedModelNote(value, workflow)]
						.filter(Boolean)
						.join(" ");

	const picker = (field: keyof StandaloneSettings, label: string, choices: Choice[], hint: string | null): React.JSX.Element => (
		<Field label={label} {...(hint ? { hint } : {})}>
			{(props) => (
				<select
					{...props}
					className="select"
					value={value[field] ?? ""}
					onChange={(ev) => set(field, ev.target.value)}
					disabled={disabled}
					data-standalone-field={field}
				>
					<option value="">{inherited[field]}</option>
					{choices.map((choice) => (
						<option key={choice.value} value={choice.value}>
							{choice.label}
						</option>
					))}
				</select>
			)}
		</Field>
	);

	return (
		<div className={styles.fields} data-standalone-fields>
			<p className={styles.help}>{STANDALONE_HELP}</p>
			{host.failed && (
				<p className="msg msg--error" role="alert">
					Couldn&rsquo;t reach the hub to check which agents and sandboxes this machine has.
				</p>
			)}
			<div className={styles.grid}>
				{picker("standaloneRunner", "Agent", agents, null)}
				{picker("standaloneModel", "Model", models, modelHint)}
				{efforts && effort?.kind !== "explain" && picker("standaloneEffort", "Effort", effortChoices, effortHint)}
				{efforts && effort?.kind === "explain" && (
					<div className={styles.effortNote} data-standalone-effort-explain>
						<span className="label">Effort</span>
						<p className="hint">{effort.text}</p>
					</div>
				)}
				{picker(
					"standalonePermissionMode",
					"Permissions",
					modes,
					value.standalonePermissionMode === null
						? workflow
							? permissionDescription(workflow.permissionMode)
							: null
						: permissionDescription(value.standalonePermissionMode),
				)}
				{picker(
					"standaloneSandbox",
					"Sandbox",
					sandboxes,
					host.sandboxes && !host.sandboxes.some((s) => s.id === "docker" && s.available)
						? "Docker isn't available on this machine."
						: null,
				)}
			</div>
			{warnings.length > 0 && onAccepted && (
				<PrivilegeConfirm
					title="This step asks for more than its workflow allows"
					reasons={warnings}
					accepted={accepted}
					onAccepted={onAccepted}
					acceptLabel="Let this step run with these settings."
					disabled={disabled}
				/>
			)}
		</div>
	);
});

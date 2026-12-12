import { STANDALONE_TITLE } from "../lib/standalone.ts";
import styles from "./StepKindToggle.module.css";

/** The kinds a step form can make. `agent` is the API's `task`. */
export type StepFormKind = "agent" | "command" | "standalone";

const LABELS: Record<StepFormKind, string> = { agent: "Agent", command: "Command", standalone: "Standalone" };

const TITLES: Record<StepFormKind, string> = {
	agent: "The workflow's agent does it, as a turn of the main conversation.",
	command: "Runs a pipeline on this machine. No agent turn, no tokens.",
	standalone: STANDALONE_TITLE,
};

/**
 * What kind of step a form makes, as a row of pills. Shared by every step form
 * so a step is the same three things wherever it is written: the form under the
 * list, the "add a step after this one" dialog (which offers no command steps)
 * and the step editor.
 */
export function StepKindToggle({
	value,
	onChange,
	kinds = ["agent", "command", "standalone"],
	commandBlocked,
	disabled = false,
}: {
	value: StepFormKind;
	onChange: (kind: StepFormKind) => void;
	kinds?: readonly StepFormKind[];
	/** Why this workflow can't have command steps, when it can't. */
	commandBlocked?: string | undefined;
	disabled?: boolean;
}): React.JSX.Element {
	return (
		<div className={styles.toggle} role="radiogroup" aria-label="Step kind" data-step-kind-toggle>
			{kinds.map((kind) => {
				const blocked = kind === "command" ? commandBlocked : undefined;
				return (
					<button
						key={kind}
						type="button"
						role="radio"
						aria-checked={value === kind}
						className={`${styles.option} ${value === kind ? styles.active : ""}`}
						onClick={() => onChange(kind)}
						disabled={disabled || blocked !== undefined}
						title={blocked ?? TITLES[kind]}
						data-step-kind={kind}
					>
						{LABELS[kind]}
					</button>
				);
			})}
		</div>
	);
}

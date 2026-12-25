import type { MilestoneStatus, TargetDisplayStatus } from "../api/types.ts";
import styles from "./TargetStatusPill.module.css";

/**
 * The status pill of a Target (its display status: `paused` while active with
 * the planner paused) or of a milestone (derived from its workflows). Workflow
 * statuses keep the shared `Badge`. Also `planner`, the violet mark of a
 * Target's planner workflow.
 */
export function TargetStatusPill({ status }: { status: TargetDisplayStatus | MilestoneStatus | "planner" | "pausing" }): React.JSX.Element {
	return (
		<span className={`${styles.pill} ${styles[`pill_${status}`] ?? ""}`} data-status={status}>
			{status}
		</span>
	);
}

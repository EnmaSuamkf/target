import type { StepStatus, WorkflowStatus } from "../api/types.ts";

/**
 * The text of a status pill (components/Badge.tsx): the status itself, which
 * the pill capitalises, except where the stored value is not a word on its
 * own — a workflow waiting for quota reads "Quota wait". Kept free of React so
 * the hub test suite can import it.
 */
export function statusLabel(status: WorkflowStatus | StepStatus | "retrying"): string {
	return status === "quota_wait" ? "Quota wait" : status;
}

/**
 * The note a step gets when its run was asked to reason at an effort that the
 * bridge running it cannot apply (agent effort, contract row E2).
 *
 * The workflow's, the recovery's and a standalone step's effort live on their
 * awb hooks (hooks.json), and a bridge that does not list the capability
 * `effort` in `GET /health` ignores the field: the CLI starts without the flag,
 * i.e. with whatever it is configured with. That is not a reason to stop the run
 * (the operator asked for an effort, not for the step to fail), so the run goes
 * on and the step says why the level did not apply, ONCE: a retry, a judge pass
 * or a second recovery of the same step with the same level finds the note
 * already there and adds nothing.
 */
import { CAPABILITY_EFFORT, type BrokerCapabilities } from "./awb-capabilities.ts";
import { getStep, listStepNotes } from "./db.ts";
import { recordHubNote } from "./step-notes.ts";

/** The note's text, word for word (the conversation context of the feature fixes it). */
export function effortNotAppliedNote(level: string): string {
	return `Effort "${level}" was not applied: the running agent-webhook-bridge does not support it. Update it and restart the hub and the broker.`;
}

/**
 * Writes the note on `stepId` when a run with `effort` was accepted by a broker
 * without the `effort` capability, unless the step already has it. Returns
 * whether it wrote one. Never throws: a note that cannot be written must not
 * fail a run that was already accepted.
 */
export function noteEffortNotApplied(
	stepId: string,
	workflowId: string,
	effort: string | null,
	capabilities: BrokerCapabilities,
): boolean {
	if (!effort || capabilities.has(CAPABILITY_EFFORT)) return false;
	try {
		if (!getStep(stepId)) return false;
		const text = effortNotAppliedNote(effort);
		if (listStepNotes(stepId).some((note) => note.content === text)) return false;
		recordHubNote(stepId, workflowId, text, "warning", "agent");
		return true;
	} catch {
		return false;
	}
}

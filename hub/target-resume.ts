/**
 * Resume Target (docs/targets.md, "Resuming a Target"): `POST /api/targets/:id/resume` ends
 * the operator's pause of a whole Target (target-pause.ts) and marks what the pause held to
 * be released.
 *
 * The operation is one transaction in the store (targets-store.ts `resumeTargetRow`): the
 * pause ends (`resumed_at` is set), what is held is marked to be released with it, and one
 * `wake` log entry is written. It answers at once and launches nothing. While the held work
 * is still to be released the Target is `resuming`: `paused_at` stays set, so the launch
 * guard (target-guard.ts) and the wake queue keep holding, and the detail shows `resuming`.
 * A Target with nothing held is settled at once and its pause ends completely.
 *
 * A repeated or concurrent request, and one for a Target that is not paused, answers
 * `resumed: false` and changes nothing: the check and the write run in one synchronous step.
 */

import { resumeTargetRow, type Target } from "./targets-store.ts";

export interface TargetResumeOutcome {
	target: Target;
	/** True only for the request that ended the pause. */
	resumed: boolean;
}

/** Ends the pause of a Target. Throws the store's `unknown_target` for a Target that does not exist. */
export function resumeTarget(
	targetId: string,
	log: (message: string, type?: "info" | "warning" | "error") => void = () => {},
): TargetResumeOutcome {
	const outcome = resumeTargetRow(targetId);
	if (outcome.resumed) log(`target '${outcome.target.name}' (${targetId}) resumed`);
	return outcome;
}

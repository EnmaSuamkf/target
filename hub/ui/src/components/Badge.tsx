import type { StepStatus, Workflow, WorkflowOrigin, WorkflowStatus } from "../api/types.ts";
import { recoveryMarkerLabel } from "../lib/recovery.ts";
import { scheduleBadge } from "../lib/scheduleView.ts";
import { statusLabel } from "../lib/statusLabel.ts";

/**
 * Status pill. A `running` badge carries a pulsing dot so in-flight work is
 * distinguishable at a glance from a settled state, which matters on a screen
 * that repaints every 2 seconds. A `queued` badge carries a steady dot
 * (accepted by the broker but waiting on the workdir lock — not yet active), and
 * so does `waiting` (held at its manual-review gate: stopped, but it's the
 * status that needs the operator to do something). `retrying` is a pending step
 * in its retry wait: nothing is running, so its dot is steady too.
 * `recovering` (a Failure recovery agent fixing the plan) has its own violet and
 * a pulsing dot: an agent is at work, but not on the workflow's steps.
 * `quota_wait` (a launch deferred until the account's quota allows it) is a
 * neutral grey pill labelled "Quota wait", without a dot: nothing runs, and the
 * hub resumes it by itself.
 */
export function Badge({
	status,
	label,
	manual,
	manualAt,
}: {
	/** `retrying` is a view state, not a stored status: a `pending` step with a `retryAt`. */
	status: WorkflowStatus | StepStatus | "retrying";
	/** Overrides the text without changing the colour (e.g. "judging"). */
	label?: string;
	/**
	 * Marks a status a person forced rather than one the engine derived. The
	 * colour is deliberately unchanged — the status means the same thing however
	 * it was reached — so the marker is a hand glyph appended inside the pill,
	 * which reads at a glance without inventing a seventh badge colour.
	 */
	manual?: boolean;
	/** ISO timestamp of the override, shown in the marker's tooltip. */
	manualAt?: string | null;
}): React.JSX.Element {
	const showDot =
		status === "running" || status === "queued" || status === "waiting" || status === "retrying" || status === "recovering";
	return (
		<span className={`badge badge--${status}`}>
			{showDot && <span className="badge__dot" aria-hidden="true" />}
			{label ?? statusLabel(status)}
			{manual && (
				<span
					className="badge__manual"
					title={`Status set manually${manualAt ? ` on ${new Date(manualAt).toLocaleString()}` : ""} — not reported by a run.`}
				>
					<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
						<path d="M12 20h9" />
						<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
					</svg>
					<span className="sr-only">status set manually</span>
				</span>
			)}
		</span>
	);
}

/** Marks workflows created and managed by a remote sync server. */
export function OriginBadge({ origin }: { origin: WorkflowOrigin }): React.JSX.Element | null {
	if (origin !== "remote") return null;
	return (
		<span className="badge badge--remote" title="Managed by remote sync server">
			Remote
		</span>
	);
}

/**
 * Marks an archived workflow. Archiving is a flag beside the status, not a
 * status of its own, so this sits next to the completed/failed pill rather
 * than replacing it. Renders nothing for a workflow that isn't archived.
 */
export function ArchivedBadge({ archivedAt }: { archivedAt: string | null | undefined }): React.JSX.Element | null {
	if (!archivedAt) return null;
	return (
		<span
			className="badge badge--archived"
			title={`Archived on ${new Date(archivedAt).toLocaleString()} — hidden from the default list; unarchive to run it again.`}
			data-archived-badge
		>
			Archived
		</span>
	);
}

/**
 * Marks a workflow's place in a schedule series (see `scheduleBadge`): the
 * armed instance ("Scheduled · next in 3h", absolute time in the tooltip), a
 * past run ("Run of <series> · <occurrence>"), or — in the warning style — a
 * missed run or a broken series, both waiting for the operator. Renders
 * nothing outside a series.
 */
export function ScheduleBadge({ workflow }: { workflow: Pick<Workflow, "schedule" | "name"> }): React.JSX.Element | null {
	const info = scheduleBadge(workflow);
	if (!info) return null;
	return (
		<span className={`badge badge--schedule-${info.tone}`} title={info.title} data-schedule-badge={info.tone}>
			{info.label}
		</span>
	);
}

/** Marks TCP packs and Resource Sets that the server pushed and owns. */
export function ServerManagedBadge(): React.JSX.Element {
	return (
		<span className="badge badge--remote" title="Pushed by the Target server; local edit and delete are disabled">
			Managed by server
		</span>
	);
}

/** Marks a catalog copy pulled onto this hub. */
export function SyncedBadge(): React.JSX.Element {
	return (
		<span className="badge badge--synced" title="Pulled from the Target server; read-only on this hub">
			Synced
		</span>
	);
}

/** Whether a server copy can be attached or applied from this hub. */
export function UsagePill({
	enabled,
	revoked = false,
}: {
	enabled: boolean;
	revoked?: boolean;
}): React.JSX.Element {
	if (enabled) {
		return <span className="badge badge--enabled">Enabled</span>;
	}
	return (
		<span
			className="badge badge--disabled"
			title={revoked ? "Access revoked by the server" : "Requires a workflow create/edit permission"}
		>
			Disabled
		</span>
	);
}

/** Synced + usage pills for a server-origin catalog row. Local rows render nothing. */
export function CatalogCopyBadges({
	item,
}: {
	item: { origin?: string; usable?: boolean; revoked?: boolean };
}): React.JSX.Element | null {
	if (item.origin !== "server") return null;
	return (
		<>
			<SyncedBadge />
			<UsagePill enabled={item.usable !== false} revoked={item.revoked === true} />
		</>
	);
}

/**
 * The step card's Failure recovery marker: shown while "Recover on failure" is
 * on, with the budget once a recovery has been used ("Recovery 1/1"). Renders
 * nothing for a step with the toggle off and no recovery used.
 */
export function RecoveryMarker({
	recoverOnFailure,
	maxRecoveries,
	recoveryCount,
}: {
	recoverOnFailure: boolean | undefined;
	maxRecoveries: number | undefined;
	recoveryCount: number | undefined;
}): React.JSX.Element | null {
	const label = recoveryMarkerLabel({ recoverOnFailure, maxRecoveries, recoveryCount });
	if (!label) return null;
	const used = recoveryCount ?? 0;
	const max = maxRecoveries ?? 1;
	const title = recoverOnFailure
		? `Recover on failure is on: if this step fails for good, an agent fixes the plan and relaunches the workflow (${used} of ${max} used).`
		: `Recover on failure is off now; ${used} of ${max} recoveries were used.`;
	return (
		<span className="badge badge--recovery" title={title} data-recovery-marker>
			<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				<path d="M3 12a9 9 0 1 0 3-6.7" />
				<path d="M3 4v5h5" />
			</svg>
			{label}
		</span>
	);
}

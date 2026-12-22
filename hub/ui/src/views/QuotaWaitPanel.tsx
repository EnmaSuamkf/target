import { useEffect, useState } from "react";
import type { QuotaWait } from "../api/types.ts";
import {
	QUOTA_WAIT_PAUSED_LABEL,
	currentRecheckOutcome,
	formatUsedPercent,
	quotaCountdownLabel,
	quotaDateTime,
	quotaReasonNote,
	quotaWaitLead,
	quotaWindowName,
	quotaWindowReset,
	recheckOutcomeMessage,
	type QuotaRecheckOutcome,
} from "../lib/quotaWait.ts";
import styles from "./QuotaWaitPanel.module.css";

/** One of the panel's run controls: the workflow's own Pause or Resume, as the detail wires it. */
export interface QuotaWaitControl {
	disabled: boolean;
	title: string;
	onClick: () => void;
}

/**
 * The workflow detail's "Quota wait" panel (usage protection, milestone 3,
 * contract row S5), shown while the hub reports a `quotaWait` on the workflow.
 *
 * It says everything the hub knows about the deferred launch — which runner and
 * model it waits for, why, each window over the threshold (kind, model scope,
 * used %, when it resets), the threshold, since when, the last and next check
 * (the next one with a countdown that ticks every second, without waiting for
 * the 2 s poll), how many checks so far, and "Paused by operator" while the
 * operator holds it — and offers the three things an operator can do about it:
 *
 * - **Recheck now** reads the quota again at once (POST …/quota-wait/recheck)
 *   and says what came of it: still waiting with the new next check, or resumed.
 *   A wait that ended meanwhile (409 `no_quota_wait`) just refreshes the view.
 * - **Pause** / **Resume** are the workflow's own controls. Pause keeps the wait
 *   and nothing resumes on its own; Resume rechecks at once (docs/quota.md,
 *   "The operator").
 *
 * Nothing on it is a secret: the wait carries no token, email, account id or
 * raw CLI output, and the account key (an opaque hash) is not shown.
 */
export function QuotaWaitPanel({
	wait,
	stepNumber,
	canRecheck,
	recheckDisabledTitle,
	onRecheck,
	pause,
	resume,
}: {
	wait: QuotaWait;
	/** The deferred step's 1-based number, or null when it is not in the list (yet). */
	stepNumber: number | null;
	canRecheck: boolean;
	/** Why Recheck now is off (a missing permission). */
	recheckDisabledTitle?: string | undefined;
	/** Rechecks and refreshes the view; resolves with what came of it. */
	onRecheck: () => Promise<QuotaRecheckOutcome>;
	/** Shown while the wait is not paused. */
	pause: QuotaWaitControl;
	/** Shown while the operator has the wait paused. */
	resume: QuotaWaitControl;
}): React.JSX.Element {
	const [now, setNow] = useState(() => Date.now());
	const [rechecking, setRechecking] = useState(false);
	const [outcome, setOutcome] = useState<QuotaRecheckOutcome | null>(null);

	// The countdown ticks by itself: the poll repaints every ~2 s, which is too
	// coarse for a seconds countdown and stops while a request is slow.
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);

	// A result belongs to the wait it was asked about.
	useEffect(() => {
		setOutcome(null);
	}, [wait.id]);

	const recheck = async (): Promise<void> => {
		setRechecking(true);
		try {
			setOutcome(await onRecheck());
		} finally {
			setRechecking(false);
		}
	};

	// "Still waiting: next check …" stops being true once the hub's own tick,
	// another recheck, or the operator's Pause/Resume has moved the wait on; the
	// facts above then say it.
	const current = currentRecheckOutcome(outcome, wait);
	const message = recheckOutcomeMessage(current);
	const paused = wait.pausedByOperator;
	const control = paused ? resume : pause;

	return (
		<section className={styles.panel} aria-label="Quota wait" data-quota-wait-panel>
			<div className={styles.head}>
				<h3 className={styles.title}>Quota wait</h3>
				{paused && (
					<span className={`badge badge--paused ${styles.paused}`} data-quota-wait-paused>
						{QUOTA_WAIT_PAUSED_LABEL}
					</span>
				)}
			</div>

			{/* Which kind of wait, in plain words: held before it was sent, deferred
			    when its queued turn came, or cut by the usage limit and continued
			    after the reset (quotaWaitLead). Same place and style for all three. */}
			<p className={styles.lead} data-quota-wait-lead data-quota-wait-origin={wait.origin ?? "launch"}>
				{quotaWaitLead(wait, stepNumber)}
			</p>

			<p className={`mono ${styles.reason}`} data-quota-wait-reason title="Why the launch waits">
				{wait.reason}
			</p>
			{quotaReasonNote(wait.reason) && (
				<p className={styles.muted} data-quota-wait-reason-note>
					{quotaReasonNote(wait.reason)}
				</p>
			)}

			<dl className={styles.facts}>
				<div className={styles.fact}>
					<dt>Runner</dt>
					<dd className="mono" data-quota-wait-runner>
						{wait.runner}
					</dd>
				</div>
				<div className={styles.fact}>
					<dt>Model</dt>
					<dd className="mono" data-quota-wait-model>
						{wait.model ?? "CLI default"}
					</dd>
				</div>
				<div className={styles.fact}>
					<dt>Threshold</dt>
					<dd data-quota-wait-threshold>above {formatUsedPercent(wait.thresholdPercent)}</dd>
				</div>
				<div className={styles.fact}>
					<dt>Checks</dt>
					<dd data-quota-wait-checks>{wait.checks}</dd>
				</div>
				<div className={styles.fact}>
					<dt>Since</dt>
					<dd data-quota-wait-since>{quotaDateTime(wait.since, true)}</dd>
				</div>
				<div className={styles.fact}>
					<dt>Last check</dt>
					<dd data-quota-wait-last-check>{quotaDateTime(wait.lastCheckAt, true)}</dd>
				</div>
				<div className={`${styles.fact} ${styles.factWide}`}>
					<dt>Next check</dt>
					<dd data-quota-wait-next-check>
						<span>{quotaDateTime(wait.nextCheckAt, true)}</span>
						<span className={styles.countdown} data-quota-wait-countdown aria-live="off">
							{quotaCountdownLabel(wait, now)}
						</span>
					</dd>
				</div>
			</dl>

			<div className={styles.windows}>
				<h4 className={styles.windowsTitle}>Blocking windows</h4>
				{wait.blockingWindows.length === 0 ? (
					<p className={styles.muted}>None recorded.</p>
				) : (
					<ul className={styles.windowList}>
						{wait.blockingWindows.map((w, i) => (
							<li key={`${w.kind}:${w.scope ?? ""}:${i}`} className={styles.window} data-quota-wait-window={w.kind}>
								<span className={`mono ${styles.windowName}`}>{quotaWindowName(w)}</span>
								<strong className={styles.windowPercent}>{formatUsedPercent(w.usedPercent)}</strong>
								<span className={styles.windowReset}>{quotaWindowReset(w)}</span>
							</li>
						))}
					</ul>
				)}
			</div>

			{message && (
				<p className={`msg msg--${message.tone} ${styles.result}`} role="status" data-quota-recheck-result={current?.kind}>
					{message.text}
				</p>
			)}

			<div className={styles.actions}>
				<button
					type="button"
					className="btn btn--primary"
					onClick={() => void recheck()}
					disabled={!canRecheck || rechecking}
					title={
						canRecheck
							? paused
								? "Read the quota again now. The wait stays paused: only the reading is recorded."
								: "Read the quota again now. If it allows the launch, the deferred step starts at once; otherwise the wait goes on."
							: recheckDisabledTitle
					}
					data-quota-recheck
				>
					{rechecking ? "Rechecking…" : "Recheck now"}
				</button>
				<button
					type="button"
					className="btn"
					onClick={control.onClick}
					disabled={control.disabled}
					title={control.title}
					data-quota-wait-control={paused ? "resume" : "pause"}
				>
					{paused ? "Resume" : "Pause"}
				</button>
			</div>
		</section>
	);
}

import { useCallback, useEffect, useId, useState } from "react";
import { ApiError, getQuotaReadings, getQuotaSettings, saveQuotaSettings } from "../api/client.ts";
import type { QuotaReading, QuotaSettings } from "../api/types.ts";
import { requires, usePermissions } from "../hooks/usePermissions.ts";
import {
	aboveThresholdTitle,
	noWindowsText,
	parseThresholdInput,
	quotaSettingsSaveError,
	quotaUsageRow,
	shortAccountKey,
} from "../lib/quotaUsage.ts";
import { formatUsedPercent } from "../lib/quotaWait.ts";
import styles from "../views/SettingsView.module.css";
import quotaStyles from "./QuotaSection.module.css";
import { Field } from "./Field.tsx";
import { Switch } from "./Switch.tsx";
import { useToast } from "./Toast.tsx";

/**
 * Settings → Quota (usage protection, milestone 3, contract row S5). Two parts:
 *
 * - **The settings** (GET/PUT /api/settings/quota): whether an agent launch is
 *   checked against the selected account's quota, and the threshold a window
 *   must exceed for the launch to wait. Saved by its own button like every
 *   section; an invalid threshold is refused inline and never sent, and the
 *   hub's own 400 `invalid_quota_settings` is shown inline too.
 * - **The usage table** (GET /api/quota): each runner's reading — status, the
 *   reason code when it is not `ok`, every window with its used % and local
 *   reset time (highlighted when it makes launches wait, by the gate's own
 *   rules), Copilot's entitlement, when it was fetched and
 *   how old it is. "Refresh" reads again past the hub's 60 s cache
 *   (?refresh=1). Read once on opening, never polled: a read can reach the
 *   provider.
 *
 * Loads its own data, like Agent models. Nothing on it is a secret: a reading
 * carries no token, email, account id or raw output; the plan name and the
 * opaque account key are shown only when the hub sends them.
 */
export function QuotaSection({ disabled = false }: { disabled?: boolean }): React.JSX.Element {
	const headingId = useId();
	const enabledHintId = useId();
	const toast = useToast();
	const { can } = usePermissions();
	// The write takes the permission of pausing a workflow (docs/quota.md).
	const canSave = can("client.workflows.execute", "client.workflows.manage");

	const [saved, setSaved] = useState<QuotaSettings | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState(true);
	const [threshold, setThreshold] = useState("");
	const [fieldError, setFieldError] = useState<string | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const [readings, setReadings] = useState<QuotaReading[] | null>(null);
	const [receivedAt, setReceivedAt] = useState(0);
	const [readingError, setReadingError] = useState<string | null>(null);
	const [reading, setReading] = useState(false);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const loaded = await getQuotaSettings();
				if (cancelled) return;
				setSaved(loaded);
				setEnabled(loaded.enabled);
				setThreshold(String(loaded.thresholdPercent));
			} catch (err) {
				if (!cancelled) setLoadError(err instanceof Error ? err.message : "Could not load the quota settings.");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const readUsage = useCallback(async (refresh: boolean): Promise<void> => {
		setReading(true);
		setReadingError(null);
		try {
			const next = await getQuotaReadings({ refresh });
			setReadings(next);
			setReceivedAt(Date.now());
			setNow(Date.now());
		} catch (err) {
			setReadingError(err instanceof Error ? err.message : "Could not read the quota.");
		} finally {
			setReading(false);
		}
	}, []);

	useEffect(() => {
		void readUsage(false);
	}, [readUsage]);

	// The age column keeps counting between reads.
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 5000);
		return () => clearInterval(timer);
	}, []);

	const save = async (ev: React.FormEvent): Promise<void> => {
		ev.preventDefault();
		setSaveError(null);
		const parsed = parseThresholdInput(threshold);
		if (!parsed.ok) {
			setFieldError(parsed.error);
			return;
		}
		setFieldError(null);
		setSaving(true);
		try {
			const next = await saveQuotaSettings({ enabled, thresholdPercent: parsed.value });
			setSaved(next);
			setEnabled(next.enabled);
			setThreshold(String(next.thresholdPercent));
			toast.success("Quota settings saved.");
		} catch (err) {
			setSaveError(
				err instanceof ApiError
					? quotaSettingsSaveError(err.status, err.message)
					: `Could not save the quota settings: ${err instanceof Error ? err.message : String(err)}.`,
			);
		} finally {
			setSaving(false);
		}
	};

	const savedThreshold = saved?.thresholdPercent ?? null;
	const rows = (readings ?? []).map((r) => quotaUsageRow(r, savedThreshold, receivedAt, now));
	const locked = disabled || saving || saved === null;

	return (
		<section className={styles.section} aria-labelledby={headingId} data-quota-settings>
			<h3 className={styles.sectionHeading} id={headingId}>
				Quota
			</h3>
			<p className="hint" data-quota-help>
				Before an agent launch on Claude, Codex or Copilot, the hub reads the selected account&rsquo;s quota. When a usage
				window is above the threshold, the launch waits (Quota wait) and resumes by itself once the window is back
				under it. An unavailable reading never blocks a launch: unknown is not a limit.
			</p>

			{loadError && (
				<p className="msg msg--error" role="alert">
					Could not load the quota settings: {loadError}
				</p>
			)}

			<form className={quotaStyles.form} onSubmit={(ev) => void save(ev)} noValidate>
				<div className={styles.toggleRow}>
					<div className={styles.toggleText}>
						<span className="label">Enabled</span>
						<p className="hint" id={enabledHintId}>
							{enabled
								? "On — launches wait while the account is above the threshold."
								: "Off — every launch goes ahead without reading the quota."}
						</p>
					</div>
					<Switch
						checked={enabled}
						onChange={(next) => {
							setEnabled(next);
							setSaveError(null);
						}}
						label="Usage protection enabled"
						describedBy={enabledHintId}
						disabled={locked}
					/>
				</div>

				<Field
					label="Threshold %"
					hint="From 1 to 100. A window strictly above it makes launches wait (at 90, 90% is allowed and 90.4% waits)."
					{...(fieldError ? { error: fieldError } : {})}
				>
					{(props) => (
						<input
							{...props}
							type="number"
							className={`input ${quotaStyles.threshold}`}
							min={1}
							max={100}
							step="any"
							inputMode="decimal"
							value={threshold}
							onChange={(ev) => {
								setThreshold(ev.target.value);
								if (fieldError) setFieldError(null);
								if (saveError) setSaveError(null);
							}}
							aria-invalid={fieldError ? true : undefined}
							disabled={locked}
							data-quota-threshold
						/>
					)}
				</Field>

				{saveError && (
					<p className="msg msg--error" role="alert" data-quota-save-error>
						{saveError}
					</p>
				)}

				<div className={styles.actions}>
					<button
						type="submit"
						className="btn btn--primary"
						disabled={locked || !canSave}
						title={canSave ? undefined : requires("client.workflows.execute", "client.workflows.manage")}
						data-quota-save
					>
						{saving ? "Saving…" : "Save"}
					</button>
					{saved && (
						<span className="hint">
							Saved: {saved.enabled ? "on" : "off"}, threshold {formatUsedPercent(saved.thresholdPercent)}
						</span>
					)}
				</div>
			</form>

			<div className={quotaStyles.usage}>
				<div className={quotaStyles.usageHead}>
					<h4 className={quotaStyles.usageTitle}>Usage</h4>
					<button
						type="button"
						className="btn btn--sm"
						onClick={() => void readUsage(true)}
						disabled={reading}
						aria-busy={reading || undefined}
						title="Read every account again now, past the hub's 60 s cache."
						data-quota-refresh
					>
						{reading ? "Refreshing…" : "Refresh"}
					</button>
				</div>

				{readingError && (
					<p className="msg msg--error" role="alert">
						Could not read the quota: {readingError}
					</p>
				)}

				{readings === null ? (
					!readingError && <p className="hint">Reading the quota…</p>
				) : (
					<table className={quotaStyles.table} data-quota-usage aria-busy={reading || undefined}>
						<thead>
							<tr>
								<th scope="col">Runner</th>
								<th scope="col">Windows</th>
								<th scope="col">Fetched</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={row.runner} data-quota-runner={row.runner} data-quota-status={row.status}>
									<td data-label="Runner">
										<div className={quotaStyles.runner}>
											<span className={quotaStyles.runnerName}>{row.runnerLabel}</span>
											<span
												className={`${quotaStyles.status} ${quotaStyles[`status_${row.status}`] ?? ""}`}
												title={row.statusText}
											>
												{row.status}
											</span>
										</div>
										{row.reason && (
											<p className={quotaStyles.reason} title={row.reasonText ?? undefined} data-quota-reason>
												<code>{row.reason}</code>
												{row.reasonText && <span> — {row.reasonText}</span>}
											</p>
										)}
										{row.entitlement && (
											<p className={quotaStyles.account} data-quota-entitlement={row.entitlement}>
												entitlement {row.entitlement}
											</p>
										)}
										{(row.plan || row.accountKey) && (
											<p className={quotaStyles.account}>
												{row.plan && <span>plan {row.plan}</span>}
												{row.accountKey && (
													<span className="mono" title={`Account key (an opaque hash): ${row.accountKey}`}>
														account {shortAccountKey(row.accountKey)}
													</span>
												)}
											</p>
										)}
									</td>
									<td data-label="Windows">
										{row.windows.length === 0 ? (
											<span className={quotaStyles.none}>
												{noWindowsText(row)}
											</span>
										) : (
											<ul className={quotaStyles.windows}>
												{row.windows.map((w, i) => (
													<li
														key={`${w.name}:${i}`}
														className={`${quotaStyles.window} ${w.above ? quotaStyles.windowAbove : ""}`}
														title={
															w.above && saved !== null
																? aboveThresholdTitle(saved.thresholdPercent, saved.enabled)
																: undefined
														}
														data-quota-window={w.name}
														data-quota-above={w.above ? "true" : undefined}
													>
														<span className={`mono ${quotaStyles.windowName}`}>{w.name}</span>
														<strong className={quotaStyles.windowPercent}>{w.percent}</strong>
														<span className={quotaStyles.windowReset}>{w.resets}</span>
														{w.above && <span className={quotaStyles.aboveTag}>above threshold</span>}
													</li>
												))}
											</ul>
										)}
									</td>
									<td data-label="Fetched">
										<span className={quotaStyles.fetched} data-quota-fetched>
											{row.fetched}
										</span>
										<span className={quotaStyles.age} data-quota-age>
											{row.age}
										</span>
										{row.source === "simulated" && <span className={quotaStyles.age}>simulated</span>}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</section>
	);
}

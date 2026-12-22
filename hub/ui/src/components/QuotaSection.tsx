import { useCallback, useEffect, useId, useState } from "react";
import { ApiError, getQuotaReadings, getQuotaSettings, saveQuotaSettings } from "../api/client.ts";
import type { QuotaHarness, QuotaReading, QuotaSettings } from "../api/types.ts";
import { requires, usePermissions } from "../hooks/usePermissions.ts";
import {
	QUOTA_HARNESSES,
	QUOTA_HARNESS_LABEL,
	buildQuotaSettingsInput,
	harnessEffective,
	inheritProtectionLabel,
	inheritThresholdPlaceholder,
	quotaSettingsDraft,
	type HarnessDraft,
	type HarnessProtectionChoice,
	type QuotaSettingsDraft,
	type QuotaSettingsErrors,
} from "../lib/quotaSettings.ts";
import { aboveThresholdTitle, noWindowsText, quotaSettingsSaveError, quotaUsageRow, shortAccountKey } from "../lib/quotaUsage.ts";
import styles from "../views/SettingsView.module.css";
import quotaStyles from "./QuotaSection.module.css";
import { Field } from "./Field.tsx";
import { Switch } from "./Switch.tsx";
import { useToast } from "./Toast.tsx";

const NO_ERRORS: QuotaSettingsErrors = { harnesses: {} };

/** The hub's own `message` of a refused save (K3's 400 names the field), when it sent one. */
function refusalMessage(err: ApiError): string | null {
	const payload = err.payload;
	if (!payload || typeof payload !== "object") return null;
	const message = (payload as { message?: unknown }).message;
	return typeof message === "string" ? message : null;
}

/**
 * Settings → Quota (usage protection; milestone 3, contract row S5; per
 * harness since milestone 6, contract row K3). Two parts:
 *
 * - **The settings** (GET/PUT /api/settings/quota, K3 only): the global switch
 *   and the default threshold, then one row per harness (Claude, Codex, GitHub
 *   Copilot) with its override controls — Protection (inherit, on, off) and
 *   Threshold % (1–100, empty = inherit) — and what is in force for it: the
 *   effective value and its source (inherited or overridden), as the hub
 *   reports them. Saved by its own button like every section; an invalid
 *   threshold is refused inline under its field and nothing is sent, and the
 *   hub's own 400 `invalid_quota_settings` (with its message) is shown inline
 *   too. Global off disables every check and keeps every harness's values.
 * - **The usage table** (GET /api/quota): each runner's reading — status, the
 *   reason code when it is not `ok`, every window with its used % and local
 *   reset time (highlighted when it makes launches wait, by the gate's own
 *   rules and that harness's effective threshold), Copilot's entitlement, when
 *   it was fetched and how old it is. "Refresh" reads again past the hub's 60 s
 *   cache (?refresh=1). Read once on opening, never polled: a read can reach
 *   the provider.
 *
 * Loads its own data, like Agent models. Nothing on it is a secret: a reading
 * carries no token, email, account id or raw output; the plan name and the
 * opaque account key are shown only when the hub sends them.
 */
export function QuotaSection({ disabled = false }: { disabled?: boolean }): React.JSX.Element {
	const headingId = useId();
	const enabledHintId = useId();
	const harnessesHintId = useId();
	const rowIdPrefix = useId();
	const toast = useToast();
	const { can } = usePermissions();
	// The write takes the permission of pausing a workflow (docs/quota.md).
	const canSave = can("client.workflows.execute", "client.workflows.manage");

	const [saved, setSaved] = useState<QuotaSettings | null>(null);
	const [draft, setDraft] = useState<QuotaSettingsDraft | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [errors, setErrors] = useState<QuotaSettingsErrors>(NO_ERRORS);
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
				setDraft(quotaSettingsDraft(loaded));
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

	/** Edits the form; the error of what changed goes away, the hub's refusal too. */
	const edit = (change: (current: QuotaSettingsDraft) => QuotaSettingsDraft, clears?: "threshold" | QuotaHarness): void => {
		setDraft((current) => (current ? change(current) : current));
		setSaveError(null);
		if (clears === "threshold") setErrors((current) => ({ harnesses: current.harnesses }));
		else if (clears) {
			setErrors((current) => {
				const harnesses = { ...current.harnesses };
				delete harnesses[clears];
				return { ...current, harnesses };
			});
		}
	};
	const editHarness = (harness: QuotaHarness, change: Partial<HarnessDraft>): void =>
		edit((current) => ({ ...current, harnesses: { ...current.harnesses, [harness]: { ...current.harnesses[harness], ...change } } }), harness);

	const save = async (ev: React.FormEvent): Promise<void> => {
		ev.preventDefault();
		if (!draft || !saved) return;
		setSaveError(null);
		// Invalid input is refused here, under its own field: nothing is sent.
		// Only the fields changed against the saved settings are sent.
		const built = buildQuotaSettingsInput(draft, saved);
		if (!built.ok) {
			setErrors(built.errors);
			return;
		}
		setErrors(NO_ERRORS);
		if (!built.changed) {
			toast.info("Nothing to save: the quota settings are as saved.");
			return;
		}
		setSaving(true);
		try {
			const next = await saveQuotaSettings(built.input);
			setSaved(next);
			setDraft(quotaSettingsDraft(next));
			toast.success("Quota settings saved.");
		} catch (err) {
			setSaveError(
				err instanceof ApiError
					? quotaSettingsSaveError(err.status, err.message, refusalMessage(err))
					: `Could not save the quota settings: ${err instanceof Error ? err.message : String(err)}.`,
			);
		} finally {
			setSaving(false);
		}
	};

	// Each runner's windows are highlighted against ITS harness's effective (saved) threshold.
	const rows = (readings ?? []).map((r) => {
		const harness = saved?.harnesses[r.runner] ?? null;
		return { row: quotaUsageRow(r, harness?.effectiveThreshold ?? null, receivedAt, now), harness };
	});
	const locked = disabled || saving || saved === null || draft === null;
	const enabled = draft?.enabled ?? true;

	return (
		<section className={styles.section} aria-labelledby={headingId} data-quota-settings>
			<h3 className={styles.sectionHeading} id={headingId}>
				Quota
			</h3>
			<p className="hint" data-quota-help>
				Before an agent launch on Claude, Codex or Copilot, the hub reads the selected account&rsquo;s quota. When a usage
				window is above the threshold of that harness, the launch waits (Quota wait) and resumes by itself once the window
				is back under it. A stale or unavailable reading never blocks a launch: unknown is not a limit.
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
								? "On — launches wait while the account is above its harness's threshold."
								: "Off — every launch goes ahead without reading the quota. Each harness keeps its own settings for when it is back on."}
						</p>
					</div>
					<Switch
						checked={enabled}
						onChange={(next) => edit((current) => ({ ...current, enabled: next }))}
						label="Usage protection enabled"
						describedBy={enabledHintId}
						disabled={locked}
					/>
				</div>

				<Field
					label="Default threshold %"
					hint="A whole number from 1 to 100, used by every harness that inherits it. A window strictly above it makes launches wait (at 90, 90% is allowed and 91% waits)."
					{...(errors.threshold ? { error: errors.threshold } : {})}
				>
					{(props) => (
						<input
							{...props}
							type="number"
							className={`input ${quotaStyles.threshold}`}
							min={1}
							max={100}
							step={1}
							inputMode="numeric"
							value={draft?.threshold ?? ""}
							onChange={(ev) => {
								const text = ev.target.value;
								edit((current) => ({ ...current, threshold: text }), "threshold");
							}}
							aria-invalid={errors.threshold ? true : undefined}
							disabled={locked}
							data-quota-threshold
						/>
					)}
				</Field>

				<div className={quotaStyles.harnesses} data-quota-harnesses>
					<h4 className={quotaStyles.usageTitle}>Per harness</h4>
					<p className="hint" id={harnessesHintId}>
						Each harness can switch protection off on its own or use its own threshold; Inherit uses the global value.
						&ldquo;In force&rdquo; is what launches on that harness are checked with now (after Save, the new values).
					</p>
					<table className={quotaStyles.harnessTable} aria-describedby={harnessesHintId}>
						<thead>
							<tr>
								<th scope="col">Harness</th>
								<th scope="col">Protection</th>
								<th scope="col">Threshold %</th>
								<th scope="col">In force</th>
							</tr>
						</thead>
						<tbody>
							{QUOTA_HARNESSES.map((harness) => {
								const label = QUOTA_HARNESS_LABEL[harness];
								const row = draft?.harnesses[harness] ?? { protection: "inherit" as const, threshold: "" };
								const error = errors.harnesses[harness];
								const errorId = `${rowIdPrefix}-${harness}-error`;
								const inForce = saved ? harnessEffective(saved, saved.harnesses[harness]) : null;
								return (
									<tr key={harness} data-quota-harness={harness}>
										<th scope="row" data-label="Harness" className={quotaStyles.harnessName}>
											{label}
										</th>
										<td data-label="Protection">
											<select
												className="input"
												value={row.protection}
												onChange={(ev) => editHarness(harness, { protection: ev.target.value as HarnessProtectionChoice })}
												aria-label={`${label} protection`}
												disabled={locked}
												data-quota-harness-protection
											>
												<option value="inherit">{inheritProtectionLabel(enabled)}</option>
												<option value="on">On</option>
												<option value="off">Off</option>
											</select>
										</td>
										<td data-label="Threshold %">
											<input
												type="number"
												className={`input ${quotaStyles.threshold}`}
												min={1}
												max={100}
												step={1}
												inputMode="numeric"
												placeholder={inheritThresholdPlaceholder(draft?.threshold ?? "")}
												value={row.threshold}
												onChange={(ev) => editHarness(harness, { threshold: ev.target.value })}
												aria-label={`${label} threshold %`}
												aria-invalid={error ? true : undefined}
												aria-describedby={error ? errorId : undefined}
												disabled={locked}
												data-quota-harness-threshold
											/>
											{error && (
												<p className={`msg msg--error ${quotaStyles.rowError}`} id={errorId} role="alert" data-quota-harness-error>
													{label}: {error}
												</p>
											)}
										</td>
										<td data-label="In force">
											{inForce ? (
												<div className={quotaStyles.inForce}>
													<span className={quotaStyles.effective} data-quota-effective>
														{inForce.value}
													</span>
													<span
														className={`${quotaStyles.source} ${saved?.harnesses[harness].source === "override" ? quotaStyles.source_override : ""}`}
														data-quota-source={saved?.harnesses[harness].source}
														title={inForce.detail}
													>
														{inForce.sourceLabel}
													</span>
													{inForce.offReason && <span className={quotaStyles.offReason}>{inForce.offReason}</span>}
													<span className={quotaStyles.detail}>{inForce.detail}</span>
												</div>
											) : (
												<span className="hint">—</span>
											)}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>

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
							Saved: {saved.enabled ? "on" : "off"}, default threshold {saved.threshold}%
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
							{rows.map(({ row, harness }) => (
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
															w.above && harness !== null
																? aboveThresholdTitle(harness.effectiveThreshold, harness.effectiveEnabled)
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

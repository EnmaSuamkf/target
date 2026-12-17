import { useEffect, useState } from "react";
import type { Account } from "../api/types.ts";
import { useIsMobile } from "../hooks/useIsMobile.ts";
import { usePermissions, type PermissionReason } from "../hooks/usePermissions.ts";
import { Field } from "./Field.tsx";
import { Modal } from "./Modal.tsx";
import { filterCatalogNavViews, type NavView } from "../lib/catalogNav.ts";
import styles from "./Header.module.css";

export type View = NavView;

const VIEW_LABELS: Record<View, string> = {
	workflows: "Workflows",
	targets: "Targets",
	templates: "Templates",
	tcps: "TCP",
	rci: "RCI",
	pipelines: "Pipelines",
	memory: "Memory",
	settings: "Settings",
};

const READ_ONLY_TITLES: Record<PermissionReason, string> = {
	not_linked: "This hub is not linked to a server role.",
	stale: "The last known role expired — waiting for the server.",
	no_owner: "This linked hub has no owner role, so it is read-only.",
	relink_required: "The device must be linked again before writes are allowed.",
	awaiting_authorization: "Waiting for the server to approve this device.",
};

function readOnlyTitle(reason: PermissionReason | null): string {
	if (reason && reason in READ_ONLY_TITLES) return READ_ONLY_TITLES[reason];
	return "Your role does not allow changes on this hub.";
}

/**
 * Icons for the phone tab bar. A bottom bar with text alone reads as a row of
 * links rather than a place to be; the glyph is what makes a tab a tab. They're
 * only rendered there — the desktop header stays text-only, as it was.
 */
const VIEW_ICONS: Record<View, React.ReactNode> = {
	workflows: (
		<>
			<path d="M8 6h13M8 12h13M8 18h13" />
			<circle cx="3.5" cy="6" r="1.5" />
			<circle cx="3.5" cy="12" r="1.5" />
			<circle cx="3.5" cy="18" r="1.5" />
		</>
	),
	targets: (
		<>
			<circle cx="12" cy="12" r="9" />
			<circle cx="12" cy="12" r="5" />
			<circle cx="12" cy="12" r="1" />
		</>
	),
	templates: (
		<>
			<rect x="3" y="3" width="8" height="8" rx="2" />
			<rect x="13" y="3" width="8" height="8" rx="2" />
			<rect x="3" y="13" width="8" height="8" rx="2" />
			<rect x="13" y="13" width="8" height="8" rx="2" />
		</>
	),
	tcps: (
		<>
			<path d="M4 7h16M4 12h10M4 17h14" />
			<circle cx="19" cy="12" r="2" />
		</>
	),
	pipelines: (
		<>
			<path d="M4 6h10l4 4v8H4z" />
			<path d="M8 13l2 2 4-4" />
		</>
	),
	rci: (
		<>
			<path d="M4 5.5h11a2 2 0 0 1 2 2V20a2 2 0 0 0-2-2H4z" />
			<path d="M17 7.5h3V20h-5" />
		</>
	),
	memory: (
		<>
			<path d="M6 3h9l3 3v15H6z" />
			<path d="M9 9h6M9 13h6M9 17h4" />
		</>
	),
	settings: (
		<>
			<path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h8M16 18h4" />
			<circle cx="16" cy="6" r="2" />
			<circle cx="8" cy="12" r="2" />
			<circle cx="14" cy="18" r="2" />
		</>
	),
};

/**
 * App bar: brand, view tabs, and the admin-token control.
 *
 * The token is the one piece of state the previous UI handled badly — it was
 * pulled in through `prompt()` at the moment an action needed it, with no way
 * to see whether one was stored or to replace a wrong one. Here it's a visible,
 * persistent affordance: the button states whether a token is set and opens a
 * dialog to set or change it.
 *
 * On a phone the three views move out of the header into a fixed bottom tab
 * bar. Two reasons: the top of a phone screen is the hardest place to reach,
 * and the header was already crowded enough there that the brand name had to be
 * hidden to fit the tabs. With the tabs gone the header becomes a thin title
 * bar and navigation lands under the thumb. It's a different element rather
 * than the same one re-positioned because a tab bar needs icons and a different
 * arrangement — but it drives exactly the same `view` state.
 */
export function Header({
	view,
	onViewChange,
	showTcpCatalog = false,
	showRciCatalog = false,
	hasToken,
	onSaveToken,
	account,
	onLogout,
}: {
	view: View;
	onViewChange: (view: View) => void;
	/** When false, the TCP catalog tab is omitted from desktop and mobile nav. */
	showTcpCatalog?: boolean;
	/** When false, the RCI catalog tab is omitted from desktop and mobile nav. */
	showRciCatalog?: boolean;
	hasToken: boolean;
	onSaveToken: (token: string) => void;
	/** The signed-in account (single-user model: one per machine). */
	account: Account;
	onLogout: () => void;
}): React.JSX.Element {
	const [dialogOpen, setDialogOpen] = useState(false);
	const [draft, setDraft] = useState("");
	const isMobile = useIsMobile();
	const tabs = filterCatalogNavViews(showTcpCatalog, showRciCatalog);
	const { readOnly, reason } = usePermissions();

	// Start each visit to the dialog from an empty field rather than showing
	// the stored secret back.
	useEffect(() => {
		if (dialogOpen) setDraft("");
	}, [dialogOpen]);

	const save = (): void => {
		const trimmed = draft.trim();
		if (!trimmed) return;
		onSaveToken(trimmed);
		setDialogOpen(false);
	};

	return (
		<>
			<header className={styles.header}>
				<div className={styles.inner}>
					<div className={styles.brand}>
						<span className={styles.mark} aria-hidden="true">
							<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
								<circle cx="12" cy="12" r="9" />
								<circle cx="12" cy="12" r="4.5" />
								<circle cx="12" cy="12" r="1" fill="currentColor" />
							</svg>
						</span>
						<span className={styles.name}>The Target Project</span>
					</div>

					{!isMobile && (
						<nav className={styles.tabs} aria-label="Views">
							{tabs.map((item) => (
								<button
									key={item}
									type="button"
									className={`${styles.tab} ${view === item ? styles.tabActive : ""}`}
									onClick={() => onViewChange(item)}
									aria-current={view === item ? "page" : undefined}
								>
									{VIEW_LABELS[item]}
								</button>
							))}
						</nav>
					)}

					<div className={styles.accountArea}>
						{readOnly && (
							<span className={styles.readOnly} title={readOnlyTitle(reason)}>
								Read-only
							</span>
						)}
						<button
							type="button"
							className={`${styles.token} ${hasToken ? styles.tokenSet : styles.tokenMissing}`}
							onClick={() => setDialogOpen(true)}
							title={
								hasToken
									? "An admin token is saved in this browser. Click to replace it."
									: "Optional: the legacy admin token, for scripts and automation. You don't need it while signed in."
							}
						>
							<span className={styles.tokenDot} aria-hidden="true" />
							{hasToken ? "Token set" : "Set token"}
						</button>
						{account.displayName && (
							<span className={styles.accountName} title="The account signed in on this machine">
								{account.displayName}
							</span>
						)}
						<button type="button" className={`btn btn--sm ${styles.logout}`} onClick={onLogout} title="Sign out of this browser">
							Sign out
						</button>
					</div>
				</div>

				<Modal
					open={dialogOpen}
					size="sm"
					title={hasToken ? "Replace admin token" : "Admin token"}
					description="The admin token lives in the hub config file (~/.target/config.json). The hub log does not print it. npm start shows it in that command's terminal. It's kept in this browser's local storage and sent as a bearer token on actions that change state."
					onClose={() => setDialogOpen(false)}
					footer={
						<>
							<button type="button" className="btn" onClick={() => setDialogOpen(false)}>
								Cancel
							</button>
							<button type="button" className="btn btn--primary" onClick={save} disabled={draft.trim() === ""}>
								Save token
							</button>
						</>
					}
				>
					<Field label="Admin token" required>
						{(props) => (
							<input
								{...props}
								type="password"
								className="input"
								autoComplete="off"
								value={draft}
								placeholder="Paste the token from the hub config file"
								onChange={(ev) => setDraft(ev.target.value)}
								onKeyDown={(ev) => {
									if (ev.key === "Enter") {
										ev.preventDefault();
										save();
									}
								}}
							/>
						)}
					</Field>
				</Modal>
			</header>

			{isMobile && (
				<nav className={styles.bottomNav} aria-label="Views">
					{tabs.map((item) => (
						<button
							key={item}
							type="button"
							className={`${styles.navItem} ${view === item ? styles.navItemActive : ""}`}
							onClick={() => onViewChange(item)}
							aria-current={view === item ? "page" : undefined}
						>
							<svg
								className={styles.navIcon}
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								{VIEW_ICONS[item]}
							</svg>
							<span className={styles.navLabel}>{VIEW_LABELS[item]}</span>
						</button>
					))}
				</nav>
			)}
		</>
	);
}

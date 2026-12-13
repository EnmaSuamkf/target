import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { getMemory, getMemoryHistoryEntry, listMemoryHistory, restoreMemory, saveMemory } from "../api/client.ts";
import type { MemoryFile, MemoryHistoryDetail, MemoryHistoryEntry } from "../api/types.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { Field } from "../components/Field.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { Modal } from "../components/Modal.tsx";
import { requires, usePermissions } from "../hooks/usePermissions.ts";
import { relativeTime } from "../lib/format.ts";
import {
	diffCounts,
	formatMemoryDate,
	lastMemoryChange,
	lineDiff,
	MEMORY_EDITOR_CLOSED,
	MEMORY_MAX_BYTES,
	MEMORY_NAME,
	MEMORY_REASON_MAX,
	memoryDirty,
	memoryEditorReducer,
	memoryPreamble,
	memoryReasonOk,
	memorySaveBody,
	memorySize,
	memorySourceLabel,
	memoryWriteProblem,
	utf8Bytes,
} from "../lib/memory.ts";
import styles from "./MemoryView.module.css";

/** How often the page re-reads the memory while nobody edits it (an agent may write meanwhile). */
const POLL_MS = 5_000;

const EDIT_PERMISSION = "client.memory.edit";

/**
 * Catalog → Memory: the operator's standing rules for Target workflows
 * (`~/.target/memory/workflows.md`, docs/memory.md). Every agent reads it; the
 * build-workflow and create-workflow skills add entries after the operator's
 * yes; here the operator reads it by section, edits the whole file, and sees and
 * restores its history.
 *
 * Saving sends the version the editor was opened with. When someone else wrote
 * meanwhile the hub answers 409: the page says so, keeps the typed text in the
 * editor, and offers Reload, which shows the current file and keeps the typed
 * text on the page. Any other refusal (a removed fixed section, the 24 KiB cap)
 * is shown with the hub's own message.
 */
export function MemoryView(): React.JSX.Element {
	const [memory, setMemory] = useState<MemoryFile | null>(null);
	const [history, setHistory] = useState<MemoryHistoryEntry[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [editor, dispatch] = useReducer(memoryEditorReducer, MEMORY_EDITOR_CLOSED);
	/** The Save dialog (asks for the reason). */
	const [askingReason, setAskingReason] = useState(false);
	const [reason, setReason] = useState("");
	const [busy, setBusy] = useState(false);
	/**
	 * Set while a save or a restore is on its way. A ref, not state: two Enter
	 * presses in a row arrive before `busy` re-renders, and a second PUT with the
	 * same baseVersion would come back as a false conflict.
	 */
	const writing = useRef(false);
	const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
	/** The history entry being looked at, and the state of its Restore. */
	const [entry, setEntry] = useState<MemoryHistoryDetail | null>(null);
	const [entryReason, setEntryReason] = useState("");
	const [entryError, setEntryError] = useState<string | null>(null);
	const [entryConflict, setEntryConflict] = useState(false);
	const { can } = usePermissions();
	const canEdit = can(EDIT_PERMISSION);
	const dirty = memoryDirty(editor);

	const refresh = useCallback(async (): Promise<MemoryFile | null> => {
		try {
			const [file, entries] = await Promise.all([getMemory(MEMORY_NAME), listMemoryHistory(MEMORY_NAME)]);
			setMemory(file);
			setHistory(entries);
			setLoadError(null);
			return file;
		} catch (err) {
			setLoadError(memoryWriteProblem(err).message);
			return null;
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	// Never while the editor is open: its base version has to stay the one it was
	// opened with, or a write by someone else would go unnoticed until too late.
	useEffect(() => {
		if (editor.editing) return;
		const timer = window.setInterval(() => {
			if (document.visibilityState === "visible") void refresh();
		}, POLL_MS);
		return () => window.clearInterval(timer);
	}, [editor.editing, refresh]);

	const openEditor = (): void => {
		if (!memory) return;
		setNotice(null);
		dispatch({ type: "open", content: memory.content, version: memory.version });
	};

	/** Re-reads the file; with the editor open, the editor gets it and the typed text is kept on the page. */
	const reload = async (): Promise<void> => {
		const file = await refresh();
		if (file) dispatch({ type: "reloaded", content: file.content, version: file.version });
	};

	const askSave = (): void => {
		setReason("");
		setAskingReason(true);
	};

	const save = async (): Promise<void> => {
		const body = memorySaveBody(editor, reason);
		if (!body || writing.current) return;
		writing.current = true;
		setBusy(true);
		try {
			const saved = await saveMemory(MEMORY_NAME, body);
			setAskingReason(false);
			dispatch({ type: "saved" });
			setMemory(saved);
			setNotice({ tone: "ok", text: `Saved. The previous text is in the history (version ${saved.version} now).` });
			void refresh();
		} catch (err) {
			// The draft stays in the editor whatever the answer was.
			setAskingReason(false);
			dispatch({ type: "failed", problem: memoryWriteProblem(err) });
		} finally {
			writing.current = false;
			setBusy(false);
		}
	};

	const openEntry = async (item: MemoryHistoryEntry): Promise<void> => {
		setEntryError(null);
		setEntryConflict(false);
		setEntryReason(`Restore the text from before the change of ${formatMemoryDate(item.at)}`);
		try {
			setEntry(await getMemoryHistoryEntry(MEMORY_NAME, item.id));
		} catch (err) {
			setNotice({ tone: "error", text: memoryWriteProblem(err).message });
		}
	};

	const restore = async (): Promise<void> => {
		if (!entry || !memory || !memoryReasonOk(entryReason) || writing.current) return;
		writing.current = true;
		setBusy(true);
		setEntryError(null);
		try {
			const restored = await restoreMemory(MEMORY_NAME, entry.id, { baseVersion: memory.version, reason: entryReason.trim() });
			setEntry(null);
			// An open editor with nothing typed would otherwise keep the old text and version.
			if (editor.editing) dispatch({ type: "cancel" });
			setMemory(restored);
			setNotice({ tone: "ok", text: `Restored the text from before the change of ${formatMemoryDate(entry.at)}. The restore is in the history too.` });
			void refresh();
		} catch (err) {
			const problem = memoryWriteProblem(err);
			if (problem.kind === "conflict") setEntryConflict(true);
			else setEntryError(problem.message);
		} finally {
			writing.current = false;
			setBusy(false);
		}
	};

	const last = lastMemoryChange(history);
	const size = memorySize(editor.editing ? utf8Bytes(editor.draft) : (memory?.bytes ?? 0));
	const preamble = useMemo(() => (memory ? memoryPreamble(memory.content) : ""), [memory]);
	const sections = useMemo(() => (memory ? memory.sections.filter((s) => s.level === 2) : []), [memory]);
	const restoreBlocked = editor.editing && dirty;

	return (
		<div className={styles.layout}>
			<section className={styles.mainPanel} aria-label="Memory">
				<div className={styles.titleRow}>
					<h2 className={styles.heading}>
						Memory <code className={styles.fileName}>{MEMORY_NAME}.md</code>
					</h2>
					<div className={styles.titleActions}>
						{!editor.editing && (
							<>
								<button type="button" className="btn btn--sm" onClick={() => void reload()}>
									Reload
								</button>
								<button
									type="button"
									className="btn btn--primary btn--sm"
									onClick={openEditor}
									disabled={!memory || !canEdit}
									title={canEdit ? "Edit the whole file" : requires(EDIT_PERMISSION)}
								>
									Edit
								</button>
							</>
						)}
					</div>
				</div>
				<p className={styles.lead}>
					The operator's standing rules for Target workflows. Every agent reads them before deciding how to do something a step does not spell
					out. The build-workflow and create-workflow skills add entries only after you approve them.
				</p>

				{loadError && (
					<p className={styles.error} role="alert">
						{loadError}
					</p>
				)}

				{memory && (
					<dl className={styles.facts}>
						<div className={styles.fact}>
							<dt>Version</dt>
							<dd>
								<code className={styles.version}>{memory.version}</code>
							</dd>
						</div>
						<div className={styles.fact}>
							<dt>Last change</dt>
							<dd className={styles.lastChange}>
								{last ? (
									<>
										<span title={last.at}>{formatMemoryDate(last.at)}</span>
										<span className={styles.sourceBadge}>{memorySourceLabel(last.source)}</span>
										<span className={styles.reason}>{last.reason}</span>
									</>
								) : (
									<span className={styles.muted}>None yet: the file is as it was installed.</span>
								)}
							</dd>
						</div>
						<div className={`${styles.fact} ${styles.sizeFact}`}>
							<dt>Size</dt>
							<dd>
								<div
									className={`${styles.sizeBar} ${size.tone === "warn" ? styles.sizeWarn : size.tone === "over" ? styles.sizeOver : ""}`}
									role="meter"
									aria-label="Size of the memory against its 24 KiB limit"
									aria-valuemin={0}
									aria-valuemax={MEMORY_MAX_BYTES}
									aria-valuenow={size.bytes}
									aria-valuetext={size.label}
								>
									<span className={styles.sizeFill} style={{ width: `${size.percent}%` }} />
								</div>
								<span className={styles.sizeLabel}>
									{size.label}
									{editor.editing ? " (your text)" : ""}
								</span>
							</dd>
						</div>
					</dl>
				)}
				{memory?.warning && !editor.editing && (
					<p className={styles.warning} role="status">
						{memory.warning}
					</p>
				)}
				{editor.editing && size.tone !== "ok" && (
					<p className={size.tone === "over" ? styles.error : styles.warning} role="status">
						{size.tone === "over"
							? "Your text is over the 24 KiB limit: the hub will refuse it. Condense it first."
							: "Your text is above 20 KiB of the 24 KiB limit. Condense it before adding more."}
					</p>
				)}

				{notice && (
					<p className={notice.tone === "ok" ? styles.ok : styles.error} role={notice.tone === "ok" ? "status" : "alert"}>
						{notice.text}
					</p>
				)}

				{!memory && !loadError && <p className={styles.muted}>Loading…</p>}

				{memory && !editor.editing && (
					<div className={styles.sections}>
						{preamble && <Markdown text={preamble} className={styles.preamble} />}
						{sections.map((section) => (
							<section key={section.heading} className={styles.section} aria-label={section.heading}>
								<h3 className={styles.sectionHeading}>{section.heading}</h3>
								{section.text ? <Markdown text={section.text} className={styles.sectionBody} /> : <p className={styles.muted}>Empty.</p>}
							</section>
						))}
					</div>
				)}

				{editor.editing && (
					<div className={styles.editorArea}>
						{editor.conflict && (
							<div className={styles.conflict} role="alert">
								<p className={styles.conflictTitle}>Someone else changed the memory.</p>
								<p className={styles.conflictText}>
									It changed after you opened the editor{editor.conflict.version ? ` (it is now version ${editor.conflict.version})` : ""}, so
									nothing was saved. Your text is still in the editor. Reload to see the current version: your text stays on this page.
								</p>
								<button type="button" className="btn btn--primary btn--sm" onClick={() => void reload()}>
									Reload
								</button>
							</div>
						)}
						{editor.error && (
							<p className={styles.error} role="alert">
								{editor.error}
							</p>
						)}
						{editor.keptDraft !== null && (
							<details className={styles.kept} open>
								<summary>Your text from before the reload (not saved)</summary>
								<pre className={styles.pre}>{editor.keptDraft}</pre>
								<div className={styles.keptActions}>
									<button type="button" className="btn btn--sm" onClick={() => dispatch({ type: "useKeptDraft" })}>
										Put it back in the editor
									</button>
									<button type="button" className="btn btn--sm" onClick={() => dispatch({ type: "dropKeptDraft" })}>
										Discard it
									</button>
								</div>
							</details>
						)}
						<textarea
							className={styles.textarea}
							aria-label="Memory file (Markdown)"
							value={editor.draft}
							spellCheck={false}
							rows={24}
							onChange={(ev) => dispatch({ type: "type", text: ev.target.value })}
						/>
						<p className={styles.muted}>
							Keep the six sections (## Hard rules, ## Agent settings, ## Roles → templates and pipelines, ## When a pipeline or template is
							missing, ## Lessons, ## Projects): the hub refuses a text without one. One entry per line: - rule (YYYY-MM-DD; why: reason).
						</p>
						<div className={styles.actions}>
							<button
								type="button"
								className="btn btn--primary"
								onClick={askSave}
								disabled={!canEdit || !dirty || busy || editor.conflict !== null}
								title={
									!canEdit
										? requires(EDIT_PERMISSION)
										: editor.conflict
											? "Reload first: someone else changed the memory"
											: !dirty
												? "Nothing changed yet"
												: undefined
								}
							>
								Save
							</button>
							<button type="button" className="btn" onClick={() => dispatch({ type: "cancel" })} disabled={busy}>
								Cancel
							</button>
							{dirty && <span className={styles.dirty}>unsaved changes</span>}
						</div>
					</div>
				)}
			</section>

			<aside className={styles.historyPanel} aria-label="History">
				<div className={styles.historyHead}>
					<h2 className={styles.heading}>
						History
						{history && history.length > 0 && <span className={styles.count}>{history.length}</span>}
					</h2>
					<p className={styles.muted}>Every change keeps the text it replaced. Open one to compare it with the current file or restore it.</p>
				</div>
				<div className={styles.historyList}>
					{history !== null && history.length === 0 ? (
						<EmptyState title="No change yet" description="Changes made here or by the skills will be listed here." />
					) : (
						(history ?? []).map((item) => (
							<button key={item.id} type="button" className={styles.historyItem} onClick={() => void openEntry(item)}>
								<span className={styles.historyRow}>
									<span className={styles.historyDate} title={item.at}>
										{formatMemoryDate(item.at)}
									</span>
									<span className={styles.sourceBadge}>{memorySourceLabel(item.source)}</span>
								</span>
								<span className={styles.historyReason}>{item.reason || "(no reason)"}</span>
								<span className={styles.historyMeta}>{relativeTime(item.at)}</span>
							</button>
						))
					)}
				</div>
			</aside>

			<Modal
				open={askingReason}
				size="sm"
				title="Why this change?"
				description="One short sentence. It goes to the history with your change."
				onClose={() => setAskingReason(false)}
				footer={
					<>
						<button type="button" className="btn" onClick={() => setAskingReason(false)} disabled={busy}>
							Cancel
						</button>
						<button type="button" className="btn btn--primary" onClick={() => void save()} disabled={busy || !memoryReasonOk(reason)}>
							{busy ? "Saving…" : "Save"}
						</button>
					</>
				}
			>
				<Field label="Reason" required>
					{(props) => (
						<input
							{...props}
							className="input"
							value={reason}
							maxLength={MEMORY_REASON_MAX}
							placeholder="For example: the QA template now runs on the throwaway hub"
							onChange={(ev) => setReason(ev.target.value)}
							onKeyDown={(ev) => {
								if (ev.key === "Enter") {
									ev.preventDefault();
									if (!busy) void save();
								}
							}}
						/>
					)}
				</Field>
			</Modal>

			{entry && memory && (
				<HistoryEntryModal
					entry={entry}
					current={memory}
					reason={entryReason}
					onReason={setEntryReason}
					error={entryError}
					conflict={entryConflict}
					busy={busy}
					canRestore={canEdit && !restoreBlocked}
					restoreTitle={!canEdit ? requires(EDIT_PERMISSION) : restoreBlocked ? "Save or cancel your edit first" : undefined}
					onRestore={() => void restore()}
					onReload={() => {
						setEntryConflict(false);
						void refresh();
					}}
					onClose={() => setEntry(null)}
				/>
			)}
		</div>
	);
}

/**
 * One history entry: the text it saved (the memory as it was before that
 * change), its line diff against the current file, and Restore. The restore
 * sends the current version, so a write in between is a conflict, not a loss.
 */
function HistoryEntryModal({
	entry,
	current,
	reason,
	onReason,
	error,
	conflict,
	busy,
	canRestore,
	restoreTitle,
	onRestore,
	onReload,
	onClose,
}: {
	entry: MemoryHistoryDetail;
	current: MemoryFile;
	reason: string;
	onReason: (value: string) => void;
	error: string | null;
	conflict: boolean;
	busy: boolean;
	canRestore: boolean;
	restoreTitle: string | undefined;
	onRestore: () => void;
	onReload: () => void;
	onClose: () => void;
}): React.JSX.Element {
	const diff = useMemo(() => lineDiff(entry.content, current.content), [entry.content, current.content]);
	const counts = diffCounts(diff);
	const identical = counts.added === 0 && counts.removed === 0;
	return (
		<Modal
			open
			size="lg"
			title={`Before the change of ${formatMemoryDate(entry.at)}`}
			description={`${memorySourceLabel(entry.source)}: ${entry.reason || "(no reason)"}`}
			onClose={onClose}
			footer={
				<>
					<button type="button" className="btn" onClick={onClose} disabled={busy}>
						Close
					</button>
					<button
						type="button"
						className="btn btn--primary"
						onClick={onRestore}
						disabled={!canRestore || busy || conflict || identical || !memoryReasonOk(reason)}
						{...(restoreTitle ? { title: restoreTitle } : identical ? { title: "This is already the current text" } : {})}
					>
						{busy ? "Restoring…" : "Restore"}
					</button>
				</>
			}
		>
			<div className={styles.entryBody}>
				<p className={styles.muted}>
					Version <code className={styles.version}>{entry.version}</code> · {entry.bytes} bytes · compared with the current file (version{" "}
					<code className={styles.version}>{current.version}</code>)
				</p>
				<h4 className={styles.entryHeading}>
					Changes since then{" "}
					<span className={styles.muted}>
						{identical ? "(none: it is the current text)" : `(+${counts.added} −${counts.removed} lines in the current file)`}
					</span>
				</h4>
				<div className={styles.diff} role="table" aria-label="Line diff from this entry to the current file">
					{diff.map((line, index) => (
						<div
							key={index}
							role="row"
							className={`${styles.diffLine} ${line.kind === "add" ? styles.diffAdd : line.kind === "remove" ? styles.diffRemove : ""}`}
						>
							<span className={styles.diffMark} aria-hidden="true">
								{line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "}
							</span>
							<span role="cell" className={styles.diffText}>
								{line.text || " "}
							</span>
						</div>
					))}
				</div>
				<details className={styles.entryText}>
					<summary>Its full text</summary>
					<pre className={styles.pre}>{entry.content}</pre>
				</details>
				{conflict && (
					<div className={styles.conflict} role="alert">
						<p className={styles.conflictText}>The memory changed since this page loaded it, so nothing was restored. Reload, then restore again.</p>
						<button type="button" className="btn btn--sm" onClick={onReload}>
							Reload
						</button>
					</div>
				)}
				{error && (
					<p className={styles.error} role="alert">
						{error}
					</p>
				)}
				<Field label="Reason for the restore" required>
					{(props) => (
						<input
							{...props}
							className="input"
							value={reason}
							maxLength={MEMORY_REASON_MAX}
							onChange={(ev) => onReason(ev.target.value)}
						/>
					)}
				</Field>
			</div>
		</Modal>
	);
}

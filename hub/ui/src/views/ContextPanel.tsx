import { useState } from "react";
import type { Workflow } from "../api/types.ts";
import { ExpandableTextarea } from "../components/ExpandableTextarea.tsx";
import { usePermissions, requires } from "../hooks/usePermissions.ts";
import { initialDraftState, isDirty, markSaved, reconcileDraft } from "./contextDraft.ts";
import styles from "./DetailPanels.module.css";

/**
 * The workflow's conversation context — a preamble injected once, before the
 * first step of a fresh conversation.
 *
 * The locking rule comes straight from the server: once `contextInjected` is
 * true the agent is already operating under this text, so editing it
 * mid-conversation would be silently inconsistent and `PATCH .../context`
 * answers 400. The field goes read-only and says how to unlock it (restart,
 * which resets the flag and starts a fresh conversation).
 *
 * The draft is local state seeded from the workflow. The 2s poll would happily
 * wipe whatever the operator is typing, so a new server value is adopted only
 * when the draft has no unsaved edits — tracked by comparing it against
 * `synced` (the text the draft last agreed with), never by focus.
 *
 * Focus is deliberately NOT the guard: clicking "Save context" blurs the
 * textarea *before* the click is dispatched, so a focus-gated resync fired on
 * that blur, reset the draft to the stale server value and disabled the Save
 * button — the typed text vanished and nothing was ever saved.
 */
export function ContextPanel({
	workflow,
	onSave,
	onAttach,
	onRemoveAttachment,
}: {
	workflow: Workflow;
	/** Resolves true only when the server really stored the context. */
	onSave: (context: string) => Promise<boolean>;
	/** Pins images to the context. They upload immediately — unlike the text, there's no draft to save. */
	onAttach: (files: File[]) => Promise<boolean>;
	onRemoveAttachment: (id: string) => void;
}): React.JSX.Element {
	const injected = workflow.contextInjected;
	// The listing leaves the text out, so a workflow just opened has none until
	// its detail arrives. The field stays read-only until then: text typed over a
	// context that isn't on screen yet would replace it on Save.
	const loading = workflow.conversationContext === undefined;
	const serverValue = workflow.conversationContext ?? "";

	const [state, setState] = useState(() => initialDraftState(workflow.id, serverValue));
	const [saving, setSaving] = useState(false);
	const [attaching, setAttaching] = useState(false);
	const { can } = usePermissions();
	const canManage = can("client.workflows.manage");

	// Reconcile during render (React's derived-state pattern) rather than in an
	// effect, so adoption can never land between a blur and the click that
	// caused it. `reconcileDraft` returns the same object when there's nothing
	// to do, which keeps this from looping.
	const current = reconcileDraft(state, workflow.id, serverValue);
	if (current !== state) setState(current);

	const draft = current.draft;
	const dirty = isDirty(current);
	const setDraft = (value: string): void => setState((prev) => ({ ...prev, draft: value }));

	const save = async (): Promise<void> => {
		if (saving || injected || !canManage) return;
		setSaving(true);
		try {
			// Only treat the draft as saved when the server actually took it —
			// otherwise a failed save would silently look persisted.
			if (await onSave(draft)) setState((prev) => markSaved(prev, draft));
		} finally {
			setSaving(false);
		}
	};

	return (
		<section className={styles.block}>
			<div className={styles.blockHead}>
				<h3 className={styles.blockTitle}>Conversation context</h3>
				<span className={`badge ${injected ? "badge--completed" : "badge--pending"}`}>
					{injected ? "injected" : workflow.hasConversationContext ? "pending" : "none"}
				</span>
			</div>

			<p className="hint">
				Background every step inherits. Delivered as its own step, pinned above the list, which the agent
				receives as its own turn before any of the workflow's real steps run.
				{injected && " Locked — the agent is already running under it. Start the workflow over to change it."}
			</p>

			<ExpandableTextarea
				value={draft}
				readOnly={loading || injected || !canManage}
				placeholder={loading ? "Loading…" : "Optional — constraints, definitions or a persona every step should share."}
				onChange={setDraft}
				aria-label="Conversation context"
				expandTitle="Edit conversation context"
				attachments={{
					items: workflow.attachments,
					// Attached images are uploaded on the spot rather than following the
					// draft's Save: they're files, not text, so there's nothing to merge —
					// and the server has to assign the path before the strip can show it.
					onAdd: async (files) => {
						if (!canManage) return;
						setAttaching(true);
						try {
							await onAttach(files);
						} finally {
							setAttaching(false);
						}
					},
					onRemove: onRemoveAttachment,
					busy: attaching || !canManage,
					label: "the conversation context",
					idPrefix: `context-${workflow.id}`,
				}}
			/>

			{!injected && (
				<div className={styles.blockActions}>
					<button
						type="button"
						className="btn btn--sm btn--primary"
						onClick={save}
						disabled={!dirty || saving || !canManage}
						title={canManage ? undefined : requires("client.workflows.manage")}
					>
						{saving ? "Saving…" : "Save context"}
					</button>
					{dirty && !saving && (
						<button type="button" className="btn btn--sm btn--ghost" onClick={() => setDraft(current.synced)}>
							Discard
						</button>
					)}
				</div>
			)}
		</section>
	);
}

import { useEffect, useRef, useState } from "react";
import { getStepConversation } from "../api/client.ts";
import type { Step, StepConversation } from "../api/types.ts";
import { usePermissions, requires } from "../hooks/usePermissions.ts";
import { modelLabel, outputDelivery, runnerLabel, sandboxLabel, standaloneFacts } from "../lib/standalone.ts";
import styles from "./StandalonePanel.module.css";
import { UsageMeter } from "./UsageMeter.tsx";

/**
 * What a standalone step's card says that no other step's does: what it runs
 * with, whether the main conversation has its output yet, and its own
 * conversation.
 *
 * That last one lives here because nothing else on the page can show it: the
 * Conversation panel, its token meter and its "Open conversation" are the MAIN
 * conversation's, and stay so while a standalone step runs.
 */
export function StandalonePanel({
	step,
	onOpenTerminal,
	busy,
}: {
	step: Step;
	/** Opens a terminal on this step's own conversation. */
	onOpenTerminal: (stepId: string) => void;
	busy: boolean;
}): React.JSX.Element {
	const delivery = outputDelivery(step);
	return (
		<div className={styles.panel} data-standalone-step>
			<dl className={styles.facts}>
				{standaloneFacts(step).map((fact) => (
					<div key={fact.label} className={styles.fact}>
						<dt>{fact.label}</dt>
						<dd title={fact.own ? "Set on this step" : "Inherited from the workflow"}>
							{fact.value}
							{/* A real space, so a narrow card breaks the line here and not inside a word. */}
							{!fact.own && fact.value !== "inherited" && (
								<>
									{" "}
									<span className={styles.inherited}>inherited</span>
								</>
							)}
						</dd>
					</div>
				))}
			</dl>

			{delivery && (
				<p
					className={`${styles.delivery} ${delivery.delivered ? styles.delivered : ""}`}
					data-output-delivered={delivery.delivered}
				>
					<span className={styles.mark} aria-hidden="true">
						{delivery.delivered ? "✓" : "○"}
					</span>
					{delivery.text}
				</p>
			)}

			{/* Keyed on the session: a step that starts a new one must not keep
			    showing the conversation of the run before. */}
			{step.sessionId ? (
				<OwnConversation key={step.sessionId} step={step} onOpenTerminal={onOpenTerminal} busy={busy} />
			) : (
				step.status === "running" && (
					<p className={styles.delivery}>Running in its own conversation. You can read it here when this run ends.</p>
				)
			)}
		</div>
	);
}

/**
 * The step's own conversation, read into the card. Asked for only when it is
 * opened, and read again when the step's status changes while it is open (a
 * judge or a retry adds turns to it).
 */
function OwnConversation({
	step,
	onOpenTerminal,
	busy,
}: {
	step: Step;
	onOpenTerminal: (stepId: string) => void;
	busy: boolean;
}): React.JSX.Element {
	const { can } = usePermissions();
	const canExecute = can("client.workflows.execute");
	const [open, setOpen] = useState(false);
	const [conversation, setConversation] = useState<StepConversation | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	// Only the latest read counts: a slow answer must not land over a newer one.
	const latest = useRef(0);

	const read = async (): Promise<void> => {
		const request = ++latest.current;
		setLoading(true);
		try {
			const answer = await getStepConversation(step.workflowId, step.id);
			if (latest.current !== request) return;
			setConversation(answer);
			setError(null);
		} catch (err) {
			if (latest.current !== request) return;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (latest.current === request) setLoading(false);
		}
	};

	useEffect(() => {
		if (open) void read();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, step.status]);

	return (
		<div className={styles.conversation}>
			<button
				type="button"
				className={styles.toggle}
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				data-view-step-conversation
			>
				{open ? "Hide this step's conversation" : "View this step's conversation"}
			</button>

			{open && (
				<>
					{error && (
						<p className="msg msg--error" role="alert">
							Couldn&rsquo;t read this step&rsquo;s conversation: {error}
						</p>
					)}
					{!conversation && loading && <p className="hint">Reading the conversation…</p>}
					{conversation && (
						<>
							<p className="hint">
								{runnerLabel(conversation.harness)} · {modelLabel(conversation.usage?.model ?? conversation.model)} ·{" "}
								{sandboxLabel(conversation.sandbox)} · session <span className="mono">{conversation.sessionId}</span>
							</p>
							{conversation.usage && <UsageMeter usage={conversation.usage} />}
							{conversation.preview ? (
								<pre className={styles.preview} data-step-conversation tabIndex={0} aria-label="This step's conversation">
									{conversation.preview.text}
								</pre>
							) : (
								<p className="hint">This machine has no transcript of that conversation.</p>
							)}
							{conversation.resumeCommand && (
								<p className="hint">
									To continue it in a terminal of your own: <code>{conversation.resumeCommand}</code>
								</p>
							)}
						</>
					)}
					<div className={styles.buttons}>
						<button type="button" className="btn btn--sm" onClick={() => void read()} disabled={loading}>
							{loading ? "Reading…" : "Refresh"}
						</button>
						<button
							type="button"
							className="btn btn--sm"
							onClick={() => onOpenTerminal(step.id)}
							disabled={busy || !canExecute}
							title={
								canExecute
									? "Opens a terminal on this machine resuming this step's own conversation, not the main one."
									: requires("client.workflows.execute")
							}
						>
							Open in a terminal
						</button>
					</div>
				</>
			)}
		</div>
	);
}

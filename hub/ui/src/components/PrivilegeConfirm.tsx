import { useEffect, useRef } from "react";
import styles from "./PrivilegeConfirm.module.css";

/**
 * The warning shown when a standalone step would be allowed more than the
 * workflow it belongs to, and the checkbox that agrees to it. Nothing that
 * needs it is sent until the box is ticked (`acceptBypassRisk`).
 *
 * It is drawn inside the form it belongs to rather than as a second dialog on
 * top: the step forms show it as soon as a choice asks for more, and the
 * dialogs that copy existing steps (create from a template, append a template,
 * clone) show it when the hub refuses, with the hub's own words as the reason.
 * That second case can land below the fold of a long form, so there it is
 * scrolled into view (`reveal`).
 */
export function PrivilegeConfirm({
	title,
	reasons,
	accepted,
	onAccepted,
	acceptLabel,
	disabled = false,
	reveal = false,
}: {
	title: string;
	/** What it would be allowed, one sentence each. */
	reasons: readonly string[];
	accepted: boolean;
	onAccepted: (accepted: boolean) => void;
	/** What ticking the box lets happen. */
	acceptLabel: string;
	disabled?: boolean;
	/** Scroll to it when it appears: the answer to something the operator just pressed. */
	reveal?: boolean;
}): React.JSX.Element {
	const blockRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (reveal) blockRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [reveal]);

	return (
		<div ref={blockRef} className={styles.block} role="alert" data-privilege-confirm>
			<p className={styles.title}>{title}</p>
			<ul className={styles.reasons}>
				{reasons.map((reason) => (
					<li key={reason}>{reason}</li>
				))}
			</ul>
			<label className={styles.accept}>
				<input
					type="checkbox"
					checked={accepted}
					onChange={(ev) => onAccepted(ev.target.checked)}
					disabled={disabled}
					data-accept-bypass-risk
				/>
				<span>
					<strong>I understand the risk.</strong> {acceptLabel}
				</span>
			</label>
		</div>
	);
}

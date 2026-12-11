/**
 * The mark of a standalone step: something solid inside a dashed frame of its
 * own, which is how the canvas draws one too. An SVG rather than a glyph, so it
 * looks the same whatever fonts the machine has.
 */
export function StandaloneMark(): React.JSX.Element {
	return (
		<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
			<rect x="2.5" y="2.5" width="19" height="19" rx="4" strokeDasharray="5 3.5" />
			<rect x="8" y="8" width="8" height="8" rx="2" fill="currentColor" stroke="none" />
		</svg>
	);
}

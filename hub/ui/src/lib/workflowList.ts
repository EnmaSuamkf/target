import type { Workflow } from "../api/types.ts";

/**
 * Folds a fresh `GET /api/workflows` into the list on screen. The listing leaves
 * `conversationContext` out (it was most of a payload polled every 2s), so the
 * text a detail request already brought is carried over: without it the open
 * workflow's context field would go blank on every poll, until the detail
 * request that follows. That request is also what refreshes the text.
 *
 * A row nobody opened yet stays without the key, which reads as "not loaded"; a
 * row the hub says has no context gets null, which is all there is to load.
 */
export function mergeWorkflowList(current: Workflow[], incoming: Workflow[]): Workflow[] {
	const loaded = new Map<string, string>();
	for (const w of current) if (typeof w.conversationContext === "string") loaded.set(w.id, w.conversationContext);
	return incoming.map((w) => {
		if (w.conversationContext !== undefined) return w;
		if (!w.hasConversationContext) return { ...w, conversationContext: null };
		const text = loaded.get(w.id);
		return text === undefined ? w : { ...w, conversationContext: text };
	});
}

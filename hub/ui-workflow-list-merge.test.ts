/**
 * Tests for how the UI folds the polled workflow list into the one on screen
 * (hub/ui/src/lib/workflowList.ts). The listing no longer carries the
 * conversation context text, so the text the open workflow's detail brought has
 * to survive the poll: losing it would blank the context field every 2s, and
 * an empty field that looks editable could be saved over the real context.
 */
import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow } from "./ui/src/api/types.ts";

const { mergeWorkflowList } = await import("./ui/src/lib/workflowList.ts");
const { initialDraftState, isDirty, reconcileDraft } = await import("./ui/src/views/contextDraft.ts");

function row(id: string, fields: Partial<Workflow>): Workflow {
	return { id, name: id, status: "draft", ...fields } as Workflow;
}

test("the text a detail request brought survives a poll, and the rest of the row is the fresh one", () => {
	const current = [row("a", { conversationContext: "background", hasConversationContext: true, status: "running" })];
	const [merged] = mergeWorkflowList(current, [row("a", { hasConversationContext: true, status: "completed" })]);
	assert.equal(merged!.conversationContext, "background");
	assert.equal(merged!.status, "completed");
});

test("a row never opened stays not loaded, which is not the same as empty", () => {
	const [merged] = mergeWorkflowList([], [row("a", { hasConversationContext: true })]);
	assert.equal(merged!.conversationContext, undefined);
	const [again] = mergeWorkflowList([merged!], [row("a", { hasConversationContext: true })]);
	assert.equal(again!.conversationContext, undefined);
});

test("a context cleared elsewhere is dropped, not carried over", () => {
	const current = [row("a", { conversationContext: "old", hasConversationContext: true })];
	const [merged] = mergeWorkflowList(current, [row("a", { hasConversationContext: false })]);
	assert.equal(merged!.conversationContext, null);
});

test("the list's order and membership are the incoming ones", () => {
	const current = [row("gone", { conversationContext: "x", hasConversationContext: true }), row("a", { hasConversationContext: false })];
	const merged = mergeWorkflowList(current, [row("new", { hasConversationContext: false }), row("a", { hasConversationContext: false })]);
	assert.deepEqual(
		merged.map((w) => w.id),
		["new", "a"],
	);
});

test("an unsaved draft and a saved one both survive polls that carry no text", () => {
	let list = [row("a", { conversationContext: "stored", hasConversationContext: true })];
	let draft = initialDraftState("a", "stored");
	draft = { ...draft, draft: "stored, edited" };
	for (let poll = 0; poll < 3; poll += 1) {
		list = mergeWorkflowList(list, [row("a", { hasConversationContext: true })]);
		draft = reconcileDraft(draft, "a", list[0]!.conversationContext ?? "");
	}
	assert.equal(draft.draft, "stored, edited");
	assert.equal(isDirty(draft), true);
});

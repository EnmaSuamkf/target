/**
 * The pure half of Catalog → Memory (views/MemoryView.tsx): sizes, the line
 * diff a history entry is shown with, what a refused write means for the page,
 * and the editor's state. No React, no DOM, no fetch, so the hub's node tests
 * import it directly (hub/ui-memory.test.ts).
 *
 * The rules themselves are the hub's (hub/memory.ts): the six fixed sections,
 * the 24 KiB cap, `baseVersion` on every write. The page only reports them.
 */
import type { MemoryHistoryEntry } from "../api/types.ts";

/** The only memory file in v1. */
export const MEMORY_NAME = "workflows";
/** The hub refuses a file larger than this (413). */
export const MEMORY_MAX_BYTES = 24 * 1024;
/** The hub warns above this. */
export const MEMORY_WARN_BYTES = 20 * 1024;
/** The longest reason the hub accepts. */
export const MEMORY_REASON_MAX = 500;

/** UTF-8 size, the unit the hub's cap is in. */
export function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

export function kib(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)} KiB`;
}

export interface MemorySize {
	bytes: number;
	/** Share of the 24 KiB cap, 0–100 (capped at 100 for the bar). */
	percent: number;
	/** `warn` above 20 KiB, `over` above the cap. */
	tone: "ok" | "warn" | "over";
	label: string;
}

/** The size bar's numbers for `bytes`. */
export function memorySize(bytes: number): MemorySize {
	const percent = Math.min(100, Math.round((bytes / MEMORY_MAX_BYTES) * 1000) / 10);
	const tone = bytes > MEMORY_MAX_BYTES ? "over" : bytes > MEMORY_WARN_BYTES ? "warn" : "ok";
	return { bytes, percent, tone, label: `${kib(bytes)} of 24 KiB` };
}

/** The text before the first `## ` heading (the file's own introduction), outside fenced code. */
export function memoryPreamble(content: string): string {
	const lines = content.replace(/\r\n?/g, "\n").split("\n");
	const out: string[] = [];
	let fence: string | null = null;
	for (const line of lines) {
		const marker = /^(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
		if (fence !== null) {
			if (marker !== null && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
		} else if (marker !== null) {
			fence = marker;
		} else if (/^##[ \t]+\S/.test(line)) {
			break;
		}
		out.push(line);
	}
	return out.join("\n").trim();
}

export interface DiffLine {
	kind: "same" | "add" | "remove";
	text: string;
}

/** Above this many table cells the middle of a diff is shown as removed-then-added lines instead. */
const MAX_DIFF_CELLS = 4_000_000;

function splitLines(text: string): string[] {
	return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
}

/** Longest-common-subsequence diff of two line lists. */
function lcsDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
	const n = a.length;
	const m = b.length;
	// table[i * (m + 1) + j] = length of the LCS of a[i..] and b[j..].
	const width = m + 1;
	const table = new Uint32Array((n + 1) * width);
	const lcs = (i: number, j: number): number => table[i * width + j] ?? 0;
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			table[i * width + j] = a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		const left = a[i] ?? "";
		const right = b[j] ?? "";
		if (left === right) {
			out.push({ kind: "same", text: left });
			i++;
			j++;
		} else if (lcs(i + 1, j) >= lcs(i, j + 1)) {
			out.push({ kind: "remove", text: left });
			i++;
		} else {
			out.push({ kind: "add", text: right });
			j++;
		}
	}
	while (i < n) out.push({ kind: "remove", text: a[i++] ?? "" });
	while (j < m) out.push({ kind: "add", text: b[j++] ?? "" });
	return out;
}

/**
 * A line diff from `before` to `after`: lines only in `before` are `remove`,
 * lines only in `after` are `add`. The common first and last lines are matched
 * directly; what is left in between goes through a longest-common-subsequence
 * table, or, if that would be huge (a pathological file), is shown as the old
 * lines removed and the new ones added.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
	const a = splitLines(before);
	const b = splitLines(after);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const same = (text: string): DiffLine => ({ kind: "same", text });
	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	const middle =
		midA.length * midB.length > MAX_DIFF_CELLS
			? [...midA.map((text): DiffLine => ({ kind: "remove", text })), ...midB.map((text): DiffLine => ({ kind: "add", text }))]
			: lcsDiff(midA, midB);
	return [...a.slice(0, start).map(same), ...middle, ...a.slice(endA).map(same)];
}

export function diffCounts(diff: readonly DiffLine[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff) {
		if (line.kind === "add") added++;
		else if (line.kind === "remove") removed++;
	}
	return { added, removed };
}

const SOURCE_LABELS: Record<string, string> = {
	ui: "Catalog → Memory",
	"build-workflow": "build-workflow skill",
	"create-workflow": "create-workflow skill",
	restore: "Restore",
};

/** Who made a change, in words. Unknown sources are shown as they are. */
export function memorySourceLabel(source: string): string {
	return SOURCE_LABELS[source] ?? source;
}

/** The last change is the newest history entry (each entry is saved by the write it names). */
export function lastMemoryChange(history: readonly MemoryHistoryEntry[] | null): MemoryHistoryEntry | null {
	return history?.[0] ?? null;
}

/** `2026-12-13 10:15` in the browser's time zone. */
export function formatMemoryDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// --- refused writes ----------------------------------------------------------

/** What a failed write means for the page. */
export type MemoryWriteProblem =
	| { kind: "conflict"; version: string | null; message: string }
	| { kind: "refused"; status: number; message: string }
	| { kind: "forbidden"; message: string }
	| { kind: "failed"; message: string };

export const MEMORY_CONFLICT_MESSAGE =
	"Someone else changed the memory after you opened the editor, so nothing was saved. Your text is still here. Reload to see the current version (your text stays on this page), then make your change again.";

/**
 * Turns an error from the API client (`ApiError`: status, message, the hub's
 * JSON as payload) into what the page says: a 409 is a conflict (with the
 * version the hub has now); a 400 or 413 is shown with the hub's own message, as
 * it came (a removed fixed section, the 24 KiB cap…).
 */
export function memoryWriteProblem(err: unknown): MemoryWriteProblem {
	const e = (err && typeof err === "object" ? err : {}) as { status?: unknown; message?: unknown; payload?: unknown };
	const status = typeof e.status === "number" ? e.status : 0;
	const payload = (e.payload && typeof e.payload === "object" ? e.payload : {}) as Record<string, unknown>;
	const hubMessage = typeof payload.message === "string" && payload.message.trim() !== "" ? payload.message : null;
	const fallback = typeof e.message === "string" && e.message !== "" ? e.message : String(err);
	if (status === 409) {
		return { kind: "conflict", version: typeof payload.version === "string" ? payload.version : null, message: MEMORY_CONFLICT_MESSAGE };
	}
	if (status === 400 || status === 413) return { kind: "refused", status, message: hubMessage ?? fallback };
	if (status === 403) {
		const permission = typeof payload.permission === "string" ? payload.permission : "client.memory.edit";
		return { kind: "forbidden", message: `Your role does not allow this change (requires ${permission}).` };
	}
	if (status === 0) return { kind: "failed", message: `The hub did not answer: ${fallback}` };
	return { kind: "failed", message: hubMessage ?? fallback };
}

// --- the editor ----------------------------------------------------------------

export interface MemoryEditorState {
	editing: boolean;
	/** The text in the editor. */
	draft: string;
	/** The file as the editor was opened (or reloaded) with. */
	original: string;
	/** The version that text has: sent as `baseVersion` on Save. */
	baseVersion: string | null;
	/** Set by a 409: someone else wrote meanwhile; the draft is kept. */
	conflict: { version: string | null } | null;
	/** The operator's own text, kept after a Reload replaced the editor's content. */
	keptDraft: string | null;
	/** The hub's refusal (400/413/403) or a network failure, as shown. */
	error: string | null;
}

export const MEMORY_EDITOR_CLOSED: MemoryEditorState = {
	editing: false,
	draft: "",
	original: "",
	baseVersion: null,
	conflict: null,
	keptDraft: null,
	error: null,
};

export type MemoryEditorAction =
	| { type: "open"; content: string; version: string }
	| { type: "type"; text: string }
	| { type: "cancel" }
	| { type: "saved" }
	| { type: "failed"; problem: MemoryWriteProblem }
	| { type: "reloaded"; content: string; version: string }
	| { type: "useKeptDraft" }
	| { type: "dropKeptDraft" };

/**
 * The editor's transitions. The ones that matter:
 * - a failed Save never touches the draft: a 409 marks the conflict, a 400/413
 *   shows the hub's message;
 * - Reload (after a conflict, or any time) puts the current file in the editor
 *   and its version as the new base, and keeps the operator's changed text in
 *   `keptDraft`, so nothing typed is lost.
 */
export function memoryEditorReducer(state: MemoryEditorState, action: MemoryEditorAction): MemoryEditorState {
	switch (action.type) {
		case "open":
			return { ...MEMORY_EDITOR_CLOSED, editing: true, draft: action.content, original: action.content, baseVersion: action.version };
		case "type":
			return { ...state, draft: action.text, error: null };
		case "cancel":
		case "saved":
			return MEMORY_EDITOR_CLOSED;
		case "failed":
			if (action.problem.kind === "conflict") return { ...state, conflict: { version: action.problem.version }, error: null };
			return { ...state, error: action.problem.message };
		case "reloaded": {
			const changed = state.editing && state.draft !== state.original && state.draft !== action.content;
			return {
				...state,
				editing: state.editing,
				draft: state.editing ? action.content : state.draft,
				original: action.content,
				baseVersion: action.version,
				conflict: null,
				error: null,
				keptDraft: changed ? state.draft : state.keptDraft,
			};
		}
		case "useKeptDraft":
			return state.keptDraft === null ? state : { ...state, draft: state.keptDraft, keptDraft: null, error: null };
		case "dropKeptDraft":
			return { ...state, keptDraft: null };
	}
}

/** True when the editor holds text that differs from what it was opened with. */
export function memoryDirty(state: MemoryEditorState): boolean {
	return state.editing && state.draft !== state.original;
}

/** A reason the hub will take: not blank, at most 500 characters. */
export function memoryReasonOk(reason: string): boolean {
	const trimmed = reason.trim();
	return trimmed !== "" && trimmed.length <= MEMORY_REASON_MAX;
}

/** The PUT body Save sends: the editor's text, the version it was based on, and the reason. */
export function memorySaveBody(state: MemoryEditorState, reason: string): { baseVersion: string; content: string; reason: string } | null {
	if (!state.editing || state.baseVersion === null || !memoryReasonOk(reason)) return null;
	return { baseVersion: state.baseVersion, content: state.draft, reason: reason.trim() };
}

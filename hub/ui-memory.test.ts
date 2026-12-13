/**
 * Catalog → Memory in the hub UI (hub/ui): the pure helpers behind the screen
 * (ui/src/lib/memory.ts) and the API calls (ui/src/api/client.ts, with `fetch`
 * stubbed) are tested directly; the components at source level — the same
 * approach as ui-failure-recovery.test.ts and ui-catalog-nav.test.ts (no DOM).
 *
 * What is pinned: the "Memory" tab in the desktop and mobile nav, the view's
 * sections / version / last change / size bar, Save asking for a reason and
 * sending PUT with the version it opened, a 409 shown as a conflict with Reload
 * and the typed text kept, the hub's 400/413 messages shown as they come, and
 * History with an entry's text, a line diff and Restore.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const { filterCatalogNavViews, NAV_VIEWS } = await import("./ui/src/lib/catalogNav.ts");
const memory = await import("./ui/src/lib/memory.ts");
const client = await import("./ui/src/api/client.ts");
const {
	diffCounts,
	formatMemoryDate,
	lastMemoryChange,
	lineDiff,
	MEMORY_EDITOR_CLOSED,
	MEMORY_MAX_BYTES,
	memoryDirty,
	memoryEditorReducer,
	memoryPreamble,
	memoryReasonOk,
	memorySaveBody,
	memorySize,
	memorySourceLabel,
	memoryWriteProblem,
	utf8Bytes,
} = memory;

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui/src");
const read = (rel: string): string => fs.readFileSync(path.join(uiDir, rel), "utf8");
const view = read("views/MemoryView.tsx");

const SEED = [
	"# Target workflow memory",
	"",
	"The operator's standing rules.",
	"",
	"## Hard rules",
	"",
	"Rules for every workflow.",
	"",
	"- Never use `run-command` without the operator's approval (2026-12-13; why: test).",
	"",
	"## Agent settings",
	"",
	"Which agent to use.",
	"",
	"## Roles → templates and pipelines",
	"",
	"Which pipeline fills each role.",
	"",
	"## When a pipeline or template is missing",
	"",
	"What to do then.",
	"",
	"## Lessons",
	"",
	"Corrections.",
	"",
	"## Projects",
	"",
	"One subsection per project.",
	"",
].join("\n");

type Captured = { url: string; method: string; body: unknown; headers: Headers };

/** Runs `fn` with `fetch` answering `status`/`payload` and returns what was sent. */
async function withFetch<T>(status: number, payload: unknown, fn: () => Promise<T>): Promise<{ captured: Captured[]; result?: T; error?: unknown }> {
	const original = globalThis.fetch;
	const captured: Captured[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		captured.push({
			url: String(input),
			method: init?.method ?? "GET",
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			headers: new Headers(init?.headers),
		});
		return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	try {
		return { captured, result: await fn() };
	} catch (error) {
		return { captured, error };
	} finally {
		globalThis.fetch = original;
	}
}

// --- the tab -------------------------------------------------------------------

test("the catalog nav has a Memory tab after Pipelines, shown whatever the catalog flags say", () => {
	assert.ok(NAV_VIEWS.includes("memory"));
	assert.equal(NAV_VIEWS.indexOf("memory"), NAV_VIEWS.indexOf("pipelines") + 1);
	for (const tcp of [true, false]) {
		for (const rci of [true, false]) assert.ok(filterCatalogNavViews(tcp, rci).includes("memory"), `tcp ${tcp}, rci ${rci}`);
	}
});

test("the header labels it Memory in the desktop tabs and the mobile bottom bar (with an icon), and App routes it to MemoryView", () => {
	const header = read("components/Header.tsx");
	assert.match(header, /memory: "Memory"/);
	assert.match(header, /const VIEW_ICONS: Record<View, React\.ReactNode> = \{[\s\S]*memory: \(/);
	assert.equal((header.match(/tabs\.map/g) ?? []).length, 2, "both navs map over the same tabs");
	assert.match(header, /<span className=\{styles\.navLabel\}>\{VIEW_LABELS\[item\]\}<\/span>/);
	const css = read("components/Header.module.css");
	assert.match(css, /\.navLabel \{[^}]*text-overflow: ellipsis/, "seven tabs fit a 390 px bar");
	const app = read("App.tsx");
	assert.match(app, /import \{ MemoryView \} from "\.\/views\/MemoryView\.tsx";/);
	assert.match(app, /displayView === "memory" \? \(\s*<MemoryView \/>/);
});

// --- the view: sections, version, last change, size ------------------------------

test("the view renders the file by sections with its version, last change and a size bar against 24 KiB", () => {
	assert.match(view, /memory\.sections\.filter\(\(s\) => s\.level === 2\)/);
	assert.match(view, /<Markdown text=\{section\.text\}/);
	assert.match(view, /<code className=\{styles\.version\}>\{memory\.version\}<\/code>/);
	assert.match(view, /const last = lastMemoryChange\(history\);/);
	assert.match(view, /formatMemoryDate\(last\.at\)/);
	assert.match(view, /memorySourceLabel\(last\.source\)/);
	assert.match(view, /\{last\.reason\}/);
	assert.match(view, /role="meter"/);
	assert.match(view, /aria-valuemax=\{MEMORY_MAX_BYTES\}/);
	assert.match(view, /style=\{\{ width: `\$\{size\.percent\}%` \}\}/);
	assert.match(view, /\{memory\?\.warning && !editor\.editing && \(/, "the hub's size warning");
});

test("memorySize: share of 24 KiB, warn above 20 KiB, over above the cap", () => {
	assert.equal(MEMORY_MAX_BYTES, 24576);
	const small = memorySize(2048);
	assert.equal(small.tone, "ok");
	assert.equal(small.percent, 8.3);
	assert.equal(small.label, "2.0 KiB of 24 KiB");
	assert.equal(memorySize(20 * 1024).tone, "ok");
	assert.equal(memorySize(20 * 1024 + 1).tone, "warn");
	assert.equal(memorySize(24 * 1024).tone, "warn");
	const over = memorySize(30_000);
	assert.equal(over.tone, "over");
	assert.equal(over.percent, 100, "the bar never draws past its end");
	assert.equal(utf8Bytes("Roles → x"), 11, "UTF-8 bytes, as the hub counts them");
});

test("memoryPreamble is the introduction before the first section; lastMemoryChange is the newest entry", () => {
	assert.equal(memoryPreamble(SEED), "# Target workflow memory\n\nThe operator's standing rules.");
	assert.equal(memoryPreamble("```\n## not a heading\n```\nintro\n## Hard rules\n"), "```\n## not a heading\n```\nintro");
	assert.equal(lastMemoryChange([]), null);
	assert.equal(lastMemoryChange(null), null);
	const newest = { id: "b", at: "2026-12-13T11:00:00.000Z", source: "ui", reason: "newer", version: "2" };
	assert.equal(lastMemoryChange([newest, { ...newest, id: "a", reason: "older" }]), newest);
	assert.equal(memorySourceLabel("ui"), "Catalog → Memory");
	assert.equal(memorySourceLabel("build-workflow"), "build-workflow skill");
	assert.equal(memorySourceLabel("restore"), "Restore");
	assert.equal(memorySourceLabel("something-new"), "something-new");
	assert.match(formatMemoryDate("2026-12-13T10:15:00.000Z"), /^2026-12-1[34] \d{2}:\d{2}$/);
});

// --- save ----------------------------------------------------------------------------

test("Save asks for a reason first and sends PUT with the version the editor was opened with", async () => {
	let state = memoryEditorReducer(MEMORY_EDITOR_CLOSED, { type: "open", content: SEED, version: "aaaaaaaaaaaaaaaa" });
	assert.equal(memoryDirty(state), false);
	state = memoryEditorReducer(state, { type: "type", text: SEED.replace("Corrections.", "Corrections.\n\n- QA-ui line (2026-12-13; why: test)") });
	assert.equal(memoryDirty(state), true);
	assert.equal(memorySaveBody(state, ""), null, "no reason, no save");
	assert.equal(memorySaveBody(state, "   "), null);
	assert.equal(memoryReasonOk("x".repeat(501)), false);
	const body = memorySaveBody(state, "  add a lesson  ");
	assert.deepEqual(body, { baseVersion: "aaaaaaaaaaaaaaaa", content: state.draft, reason: "add a lesson" });

	const saved = { name: "workflows", version: "bbbbbbbbbbbbbbbb", bytes: 1, content: state.draft, sections: [], historyId: "h1" };
	const { captured, result } = await withFetch(200, saved, () => client.saveMemory("workflows", body!));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "PUT");
	assert.equal(captured[0].url, "/api/memory/workflows");
	assert.deepEqual(captured[0].body, { baseVersion: "aaaaaaaaaaaaaaaa", content: state.draft, reason: "add a lesson" });
	assert.equal(captured[0].headers.get("content-type"), "application/json");
	assert.deepEqual(result, saved);
	assert.equal(memoryEditorReducer(state, { type: "saved" }).editing, false);

	// The view: Save opens the reason dialog; the dialog's Save sends that body.
	assert.match(view, /onClick=\{askSave\}/);
	assert.match(view, /title="Why this change\?"/);
	assert.match(view, /<Field label="Reason" required>/);
	assert.match(view, /const body = memorySaveBody\(editor, reason\);/);
	assert.match(view, /await saveMemory\(MEMORY_NAME, body\)/);
	assert.match(view, /disabled=\{busy \|\| !memoryReasonOk\(reason\)\}/);
});

test("reads go to GET /api/memory/workflows and its history", async () => {
	const file = await withFetch(200, { name: "workflows", version: "v", bytes: 1, content: SEED, sections: [] }, () => client.getMemory());
	assert.equal(file.captured[0].url, "/api/memory/workflows");
	assert.equal(file.captured[0].method, "GET");
	const list = await withFetch(200, [], () => client.listMemoryHistory());
	assert.equal(list.captured[0].url, "/api/memory/workflows/history");
	const entry = await withFetch(200, {}, () => client.getMemoryHistoryEntry("workflows", "2026-12-13T10-00-00.000Z-ui"));
	assert.equal(entry.captured[0].url, "/api/memory/workflows/history/2026-12-13T10-00-00.000Z-ui");
});

// --- conflict ----------------------------------------------------------------------------

test("a 409 is a conflict: the typed text stays in the editor, Reload shows the current file and keeps the text on the page", async () => {
	const { error } = await withFetch(409, { error: "stale_version", message: "The memory changed since you read it.", version: "cccccccccccccccc" }, () =>
		client.saveMemory("workflows", { baseVersion: "aaaaaaaaaaaaaaaa", content: SEED, reason: "r" }),
	);
	assert.ok(error instanceof client.ApiError);
	assert.equal(error.status, 409);
	const problem = memoryWriteProblem(error);
	assert.equal(problem.kind, "conflict");
	assert.equal(problem.kind === "conflict" ? problem.version : null, "cccccccccccccccc");
	assert.match(problem.message, /Someone else changed the memory/);

	const typed = `${SEED}- QA-typed line\n`;
	let state = memoryEditorReducer(MEMORY_EDITOR_CLOSED, { type: "open", content: SEED, version: "aaaaaaaaaaaaaaaa" });
	state = memoryEditorReducer(state, { type: "type", text: typed });
	state = memoryEditorReducer(state, { type: "failed", problem });
	assert.deepEqual(state.conflict, { version: "cccccccccccccccc" });
	assert.equal(state.draft, typed, "the typed text is still in the editor");
	assert.equal(state.editing, true);

	const theirs = SEED.replace("Corrections.", "Corrections.\n\n- QA-other writer");
	state = memoryEditorReducer(state, { type: "reloaded", content: theirs, version: "cccccccccccccccc" });
	assert.equal(state.conflict, null);
	assert.equal(state.draft, theirs, "the editor shows the current file");
	assert.equal(state.baseVersion, "cccccccccccccccc", "the next save is based on it");
	assert.equal(state.keptDraft, typed, "the typed text is kept on the page");
	state = memoryEditorReducer(state, { type: "useKeptDraft" });
	assert.equal(state.draft, typed);
	assert.equal(state.keptDraft, null);
	assert.equal(state.baseVersion, "cccccccccccccccc");

	// The view: the conflict banner with Reload, Save held until then, the kept text shown.
	assert.match(view, /\{editor\.conflict && \(/);
	assert.match(view, /Someone else changed the memory\./);
	assert.match(view, /onClick=\{\(\) => void reload\(\)\}/);
	assert.match(view, /dispatch\(\{ type: "reloaded", content: file\.content, version: file\.version \}\)/);
	assert.match(view, /editor\.conflict !== null\}/, "Save waits for the reload");
	assert.match(view, /Your text from before the reload \(not saved\)/);
	assert.match(view, /dispatch\(\{ type: "failed", problem: memoryWriteProblem\(err\) \}\)/);
});

// --- refusals ----------------------------------------------------------------------------------

test("400 and 413 refusals are shown with the hub's own message and the text stays", async () => {
	const missing = "The memory must keep its fixed sections (## Hard rules, …). Missing: ## Lessons. Nothing was saved.";
	const refused400 = await withFetch(400, { error: "fixed_heading_missing", message: missing, missing: ["Lessons"] }, () =>
		client.saveMemory("workflows", { baseVersion: "a", content: "x", reason: "r" }),
	);
	const p400 = memoryWriteProblem(refused400.error);
	assert.deepEqual(p400, { kind: "refused", status: 400, message: missing });

	const tooBig = "The memory would be 25000 bytes; the limit is 24576 (24 KiB). Condense it first.";
	const refused413 = await withFetch(413, { error: "memory_too_large", message: tooBig, bytes: 25000, limit: 24576 }, () =>
		client.saveMemory("workflows", { baseVersion: "a", content: "x", reason: "r" }),
	);
	assert.deepEqual(memoryWriteProblem(refused413.error), { kind: "refused", status: 413, message: tooBig });

	const forbidden = memoryWriteProblem(new client.ApiError(403, "forbidden", { error: "forbidden", permission: "client.memory.edit" }));
	assert.equal(forbidden.kind, "forbidden");
	assert.match(forbidden.message, /client\.memory\.edit/);
	assert.equal(memoryWriteProblem(new client.ApiError(0, "Failed to fetch")).kind, "failed");

	let state = memoryEditorReducer(MEMORY_EDITOR_CLOSED, { type: "open", content: SEED, version: "a" });
	const withoutLessons = SEED.replace("## Lessons\n", "");
	state = memoryEditorReducer(state, { type: "type", text: withoutLessons });
	state = memoryEditorReducer(state, { type: "failed", problem: p400 });
	assert.equal(state.error, missing);
	assert.equal(state.draft, withoutLessons, "nothing typed is lost");
	assert.equal(state.conflict, null);
	assert.equal(memoryEditorReducer(state, { type: "type", text: SEED }).error, null, "typing clears the message");

	assert.match(view, /\{editor\.error && \(\s*<p className=\{styles\.error\} role="alert">\s*\{editor\.error\}/);
});

// --- history, diff, restore -------------------------------------------------------------------

test("lineDiff marks the lines removed from and added to the entry's text", () => {
	const diff = lineDiff("a\nb\nc\n", "a\nc\nd\n");
	assert.deepEqual(diff, [
		{ kind: "same", text: "a" },
		{ kind: "remove", text: "b" },
		{ kind: "same", text: "c" },
		{ kind: "add", text: "d" },
	]);
	assert.deepEqual(diffCounts(diff), { added: 1, removed: 1 });
	assert.ok(lineDiff(SEED, SEED).every((line) => line.kind === "same"));
	const lesson = SEED.replace("Corrections.", "Corrections.\n\n- QA-ui line");
	assert.deepEqual(diffCounts(lineDiff(SEED, lesson)), { added: 2, removed: 0 });
	assert.deepEqual(diffCounts(lineDiff(lesson, SEED)), { added: 0, removed: 2 });
	// A pathological pair (thousands of different lines) still answers, line by line.
	const many = (prefix: string) => Array.from({ length: 2500 }, (_, i) => `${prefix}${i}`).join("\n");
	assert.deepEqual(diffCounts(lineDiff(many("x"), many("y"))), { added: 2500, removed: 2500 });
});

test("History lists entries (date, source, reason); an entry shows its text and the diff, and Restore sends the current version", async () => {
	assert.match(view, /\(history \?\? \[\]\)\.map\(\(item\) =>/);
	assert.match(view, /formatMemoryDate\(item\.at\)/);
	assert.match(view, /memorySourceLabel\(item\.source\)/);
	assert.match(view, /item\.reason/);
	assert.match(view, /getMemoryHistoryEntry\(MEMORY_NAME, item\.id\)/);
	assert.match(view, /lineDiff\(entry\.content, current\.content\)/);
	assert.match(view, /<pre className=\{styles\.pre\}>\{entry\.content\}<\/pre>/);
	assert.match(view, /restoreMemory\(MEMORY_NAME, entry\.id, \{ baseVersion: memory\.version, reason: entryReason\.trim\(\) \}\)/);
	assert.match(view, /if \(problem\.kind === "conflict"\) setEntryConflict\(true\);/);
	assert.match(view, />\s*Restore\s*<|"Restore"\}/);

	const restored = { name: "workflows", version: "dddddddddddddddd", bytes: 1, content: SEED, sections: [], historyId: "h2" };
	const { captured, result } = await withFetch(200, restored, () =>
		client.restoreMemory("workflows", "2026-12-13T10-00-00.000Z-ui", { baseVersion: "cccccccccccccccc", reason: "undo" }),
	);
	assert.equal(captured[0].method, "POST");
	assert.equal(captured[0].url, "/api/memory/workflows/history/2026-12-13T10-00-00.000Z-ui/restore");
	assert.deepEqual(captured[0].body, { baseVersion: "cccccccccccccccc", reason: "undo" });
	assert.deepEqual(result, restored);

	const stale = await withFetch(409, { error: "stale_version", version: "eeeeeeeeeeeeeeee" }, () =>
		client.restoreMemory("workflows", "id", { baseVersion: "old", reason: "undo" }),
	);
	assert.equal(memoryWriteProblem(stale.error).kind, "conflict");
});

test("edit controls need client.memory.edit; the page is one column under 900 px and nothing is wider than the screen", () => {
	assert.match(view, /const canEdit = can\(EDIT_PERMISSION\);/);
	assert.match(view, /const EDIT_PERMISSION = "client\.memory\.edit";/);
	assert.match(view, /title=\{canEdit \? "Edit the whole file" : requires\(EDIT_PERMISSION\)\}/);
	const css = read("views/MemoryView.module.css");
	assert.match(css, /@media \(max-width: 900px\) \{\s*\.layout \{\s*grid-template-columns: minmax\(0, 1fr\);/);
	assert.match(css, /\.textarea \{[^}]*font-family: var\(--font-mono\);[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/);
	assert.match(css, /\.diffText \{[^}]*overflow-wrap: anywhere;/);
	assert.match(css, /\.pre \{[^}]*overflow-wrap: anywhere;/);
	assert.match(view, /aria-label="Memory file \(Markdown\)"/);
});

test("one save or restore at a time: a second Enter while a write is on its way sends nothing", () => {
	assert.match(view, /const writing = useRef\(false\);/);
	assert.match(view, /if \(!body \|\| writing\.current\) return;\s*writing\.current = true;/, "save() refuses to start a second PUT");
	assert.match(view, /\|\| writing\.current\) return;\s*writing\.current = true;\s*setBusy\(true\);\s*setEntryError\(null\);/, "restore() too");
	assert.equal((view.match(/writing\.current = false;/g) ?? []).length, 2, "both release it when they finish");
	assert.match(view, /if \(ev\.key === "Enter"\) \{\s*ev\.preventDefault\(\);\s*if \(!busy\) void save\(\);/);
});

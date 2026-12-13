/**
 * The operator's existing harness conversations, read straight off disk, so a
 * workflow can be created to RUN ON one instead of starting from a blank
 * context box.
 *
 * The motivating case: you are already talking to `claude` (or `free-code`)
 * about a piece of work, you decide it should become a workflow, and you want
 * the workflow to carry on in that same conversation.
 *
 * ## Adoption, not import
 *
 * This module used to condense the transcript into a workflow's
 * `conversation_context` — a summary of a conversation, delivered as one turn to
 * a brand-new session. That was always a lossy copy of something the machine
 * already had: the conversation itself, which both harnesses can resume. So the
 * workflow now ADOPTS the session instead (`adoptedSessionId` in db.ts, seeded
 * into `lastSessionId` at creation), and its very first step dispatches with
 * that session id — i.e. `claude --resume <uuid>` / `free-code --session
 * <path>`, the same mechanism every step after the first has always used to
 * chain onto the previous one. The agent therefore starts the workflow with the
 * conversation's full history, exactly as the operator left it, with nothing
 * truncated and no context step spent restating it.
 *
 * What adoption costs, and why the constraints below exist: the workflow writes
 * into the operator's own conversation. That is the point — reopening it shows
 * the workflow's steps continuing the thread — but it means the runner and the
 * working directory are no longer free choices. They are the conversation's:
 *
 *  - the RUNNER must be the harness that wrote the transcript (a claude uuid
 *    means nothing to free-code, and vice versa);
 *  - the WORKDIR must be the conversation's own, because that is where the
 *    harness looks the session up (claude derives its `projects/<slug>` from the
 *    cwd, so `--resume` from anywhere else simply doesn't find it) and because
 *    the work continues in the repo it was about.
 *
 * `adoptability` below answers, for one conversation, whether those hold — the
 * server refuses a create that can't satisfy them, rather than producing a
 * workflow that dies at step 1 or silently opens a fresh session.
 *
 * Four harnesses, four on-disk layouts — the same split transcript.ts documents,
 * but walked in the opposite direction (there: workdir + session id → file;
 * here: enumerate the files and report what's in them):
 *
 * - **Claude Code** — `~/.claude/projects/<slug>/<sessionId>.jsonl`. The slug is
 *   a lossy encoding of the workdir (every non `a-zA-Z0-9-` char becomes `-`),
 *   so the workdir is read from the records' own `cwd` field rather than
 *   decoded from the directory name. The session id is the file's basename,
 *   which is exactly what `claude --resume` takes.
 * - **free-code** — `~/.free-code/agent/sessions/<slug>/<stamp>_<uuid>.jsonl`,
 *   plus the copies awb's adapter keeps under
 *   `~/.agent-webhook-bridge/sessions/<hook>/`. Here the session id IS the
 *   absolute path (that's what `free-code --session` takes), so no slug is
 *   involved at all.
 * - **Cursor Agent** — `~/.cursor/chats/<projectHash>/<chatId>/store.db`, with
 *   optional JSONL transcripts under
 *   `~/.cursor/projects/.../agent-transcripts/<chatId>/`. The session id is the
 *   chat uuid (what `agent --resume` takes), scoped to the workspace recorded
 *   in the transcript's `system` init line when one exists.
 * - **GitHub Copilot CLI** — `<COPILOT_HOME or ~/.copilot>/session-state/<uuid>/`,
 *   whose `events.jsonl` is the transcript (a directory without one — a bare
 *   `workspace.yaml`, say — is not a conversation and is skipped). The session
 *   id is the directory name, a bare uuid (what `copilot --resume=` takes).
 *   `workspace.yaml` names the directory it ran in (`cwd:`) and the session
 *   (`name:`); the `session.start` event's `data.context.cwd` and the first user
 *   turn are the fallbacks.
 *
 * Only depth 2 is walked (a session dir's `.jsonl` children), which is also what
 * keeps subagent transcripts out: claude nests those at
 * `<sessionId>/subagents/*.jsonl` and free-code keeps a whole `subagents/` tree,
 * and neither is a conversation the operator ever had.
 *
 * ## The preview is for identification only
 *
 * `readConversationPreview` renders the tail of a transcript so the operator can
 * confirm, by eye, that this is the conversation they mean. It is deliberately
 * NOT what the workflow receives — the workflow receives the conversation — so
 * it drops tool calls, results and thinking (the bulk of a file that runs to
 * megabytes) and keeps only the last few prose turns. Nothing about it is on the
 * workflow's critical path: get it wrong and a preview looks odd, not a workflow
 * runs on the wrong history.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PublishableRunner } from "./awb.ts";
import { codexRoot, copilotHome } from "./transcript.ts";

/** One conversation the operator can pick as the source for a new workflow. */
export interface ConversationSummary {
	/** Which CLI produced it — the same identifier a workflow's `runner` takes. */
	runner: PublishableRunner;
	/**
	 * What the harness resumes by, and the only handle the API accepts: a uuid
	 * for claude, the transcript's absolute path for free-code. Deliberately the
	 * same value `harnessResumeCommand` wants, so "open this conversation in a
	 * terminal" needs no second lookup.
	 */
	sessionId: string;
	/** Absolute path of the transcript file (equal to `sessionId` for free-code). */
	path: string;
	/** Directory the conversation ran in, read from the records; null when none said. */
	workdir: string | null;
	/** First real thing the human said, one line — what makes the list readable. */
	title: string;
	/** Transcript mtime: when the conversation was last spoken in. */
	updatedAt: string;
	sizeBytes: number;
}

/**
 * The tail of a conversation, for the operator to recognise it by. See "The
 * preview is for identification only" above: this is never given to an agent.
 */
export interface ConversationPreview {
	/** The rendered turns, newest last, as shown in the picker. */
	text: string;
	/** Prose turns found in the transcript. */
	turns: number;
	/** How many of them the preview shows. */
	shownTurns: number;
}

/**
 * Whether a workflow can be created to run ON a conversation, and — when it
 * can't — the sentence the operator gets instead. See "Adoption, not import".
 */
export interface Adoptability {
	ok: boolean;
	/** The workdir the workflow must use; null exactly when `ok` is false for that reason. */
	workdir: string | null;
	/** Why not, in the operator's terms. Null when `ok`. */
	reason: string | null;
}

/**
 * How much of the head of a transcript is read at a time to label it. Enough to
 * clear the preamble records (mode, permissions, file-history snapshots) and
 * reach the first human turn in one read, without pulling megabytes per file
 * just to draw a list.
 */
const HEAD_CHUNK_BYTES = 64 * 1024;

/**
 * How far `readHead` will keep reading when one chunk didn't answer both
 * questions.
 *
 * This used to be a single 64 KB read, and a record can be much bigger than the
 * whole chunk: paste three screenshots into your first message and that one turn
 * runs to ~170 KB, with the record's `cwd` at the END of it. The head then held
 * nothing but the preamble plus a truncated line that `JSON.parse` throws away,
 * so a conversation that recorded its directory perfectly well was reported as
 * having none — and `adoptability` turns that into a refusal to build a workflow
 * on it ("nowhere to resume it from"), which is a hard stop for the operator,
 * not a cosmetic one. It also fell back to the file name for the title, i.e. a
 * row in the picker labelled with a bare uuid.
 *
 * So the read continues chunk by chunk until both answers are in hand. The
 * ceiling is what keeps a pathological file from being read end to end for a
 * label; normal transcripts still cost exactly one chunk, since the loop stops
 * as soon as it has what it came for.
 */
const HEAD_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Safety ceiling on how many conversations one listing returns, newest first.
 *
 * This used to be 100, which on a working machine silently hid most of what was
 * there — 291 of 391 claude transcripts, here — with nothing in the response to
 * say so. A picker that quietly omits your conversation is worse than a slow
 * one, so the ceiling is now high enough not to bite in practice, and when it
 * does bite the count comes back alongside the list (`total`) so the UI can say
 * what it isn't showing. Listing all 391 costs ~100ms, which is the head-read of
 * each file; this is a local single-user tool, so that is a fine trade.
 */
const MAX_CONVERSATIONS = 1000;

/**
 * How many trailing prose turns the preview shows. Enough to recognise where a
 * conversation got to — which is the only question it answers — without
 * rendering a megabyte into the form.
 */
export const DEFAULT_PREVIEW_TURNS = 12;

/** Per-turn cap in the preview, so one pasted file doesn't fill the panel. */
const MAX_TURN_CHARS = 2000;

/** Longest title shown in the picker. */
const MAX_TITLE_CHARS = 160;

/** Where each harness keeps its session transcripts, in the order they're searched. */
function sessionRoots(runner: PublishableRunner): string[] {
	const home = os.homedir();
	if (runner === "claude") return [path.join(home, ".claude", "projects")];
	if (runner === "cursor") return [path.join(home, ".cursor", "chats")];
	if (runner === "codex") return [codexRoot()];
	if (runner === "copilot") return [path.join(copilotHome(), "session-state")];
	return [
		path.join(home, ".free-code", "agent", "sessions"),
		// awb's free-code adapter writes the sessions IT spawned here — including
		// every existing workflow's — so they're offered too: "turn that run into a
		// new workflow" is the same operation.
		path.join(home, ".agent-webhook-bridge", "sessions"),
	];
}

interface FileEntry {
	file: string;
	mtimeMs: number;
	size: number;
}

/**
 * Every transcript directly inside a session directory of `root`. Depth 2 only:
 * anything deeper is a subagent transcript (claude's `<id>/subagents/`) or an
 * artifact directory, neither of which is a conversation.
 */
function transcriptFiles(root: string): string[] {
	if (root === codexRoot()) return Array.from(fs.globSync("*/*/*/rollout-*.jsonl", { cwd: root }), file => path.join(root, file));
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		// No such harness on this machine — an empty list, never an error.
		return [];
	}
	const files: string[] = [];
	for (const dir of dirs) {
		if (!dir.isDirectory()) continue;
		// free-code keeps its subagent sessions in a sibling directory rather than
		// under the parent session, so it has to be excluded by name.
		if (dir.name === "subagents") continue;
		const full = path.join(root, dir.name);
		try {
			for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
				if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path.join(full, entry.name));
			}
		} catch {
			// Unreadable session dir: skip it, keep listing the rest.
		}
	}
	return files;
}

/** `events.jsonl` of every Copilot session directory of `root` (depth 1: session-state/<uuid>/). */
function copilotEventFiles(root: string): string[] {
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const dir of dirs) {
		if (!dir.isDirectory()) continue;
		const file = path.join(root, dir.name, "events.jsonl");
		try {
			if (fs.statSync(file).isFile()) files.push(file);
		} catch {
			// No events.jsonl: a session dir that holds only a workspace.yaml.
		}
	}
	return files;
}

/** Cursor chat directories that contain a `store.db` (depth: chats/<hash>/<chatId>/). */
function cursorChatDirs(root: string): string[] {
	let projectDirs: fs.Dirent[];
	try {
		projectDirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const dirs: string[] = [];
	for (const project of projectDirs) {
		if (!project.isDirectory()) continue;
		const projectPath = path.join(root, project.name);
		let chats: fs.Dirent[];
		try {
			chats = fs.readdirSync(projectPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const chat of chats) {
			if (!chat.isDirectory()) continue;
			const chatDir = path.join(projectPath, chat.name);
			try {
				if (fs.existsSync(path.join(chatDir, "store.db"))) dirs.push(chatDir);
			} catch {
				// Unreadable chat dir: skip it.
			}
		}
	}
	return dirs;
}

/** JSONL transcript for a Cursor chat id, when awb-style transcripts exist on disk. */
function cursorTranscriptFile(chatId: string): string | null {
	const projectsRoot = path.join(os.homedir(), ".cursor", "projects");
	let projects: fs.Dirent[];
	try {
		projects = fs.readdirSync(projectsRoot, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const dir = path.join(projectsRoot, project.name, "agent-transcripts", chatId);
		let files: string[];
		try {
			files = fs
				.readdirSync(dir, { withFileTypes: true })
				.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
				.map((entry) => path.join(dir, entry.name));
		} catch {
			continue;
		}
		if (files.length > 0) return files[0] ?? null;
		const nested = path.join(dir, chatId);
		try {
			const inner = fs
				.readdirSync(nested, { withFileTypes: true })
				.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
				.map((entry) => path.join(nested, entry.name));
			if (inner.length > 0) return inner[0] ?? null;
		} catch {
			// No nested transcript dir.
		}
	}
	return null;
}

/** Title/workdir hints from Cursor's per-chat `meta.json`, when no transcript exists yet. */
function readCursorMeta(chatDir: string): { workdir: string | null; title: string | null } {
	try {
		const meta = JSON.parse(fs.readFileSync(path.join(chatDir, "meta.json"), "utf8")) as Record<string, unknown>;
		const title = typeof meta.title === "string" && meta.title.trim() !== "" ? meta.title.trim() : null;
		const workdir =
			typeof meta.workspace === "string" && meta.workspace.trim() !== ""
				? meta.workspace.trim()
				: typeof meta.cwd === "string" && meta.cwd.trim() !== ""
					? meta.cwd.trim()
					: null;
		return { workdir, title };
	} catch {
		return { workdir: null, title: null };
	}
}

/** The transcripts for `runner`, newest first, capped. */
function indexFiles(runner: PublishableRunner): FileEntry[] {
	const entries: FileEntry[] = [];
	if (runner === "cursor") {
		for (const chatDir of cursorChatDirs(path.join(os.homedir(), ".cursor", "chats"))) {
			const chatId = path.basename(chatDir);
			const transcript = cursorTranscriptFile(chatId);
			const file = transcript ?? path.join(chatDir, "store.db");
			try {
				const stat = fs.statSync(file);
				if (!stat.isFile() || stat.size === 0) continue;
				entries.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
			} catch {
				// Vanished between discovery and stat.
			}
		}
	} else {
		for (const root of sessionRoots(runner)) {
			for (const file of runner === "copilot" ? copilotEventFiles(root) : transcriptFiles(root)) {
				try {
					const stat = fs.statSync(file);
					// A zero-byte transcript is a session that never said anything; it has
					// no context to import and resuming it shows an empty window.
					if (!stat.isFile() || stat.size === 0) continue;
					entries.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
				} catch {
					// Vanished between readdir and stat — fine, it's just not listed.
				}
			}
		}
	}
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return entries;
}

/** The handle the API and the resume command use for a transcript. */
function sessionIdOf(runner: PublishableRunner, file: string): string {
	if (runner === "codex") return path.basename(file, ".jsonl").slice(-36);
	if (runner === "claude") return path.basename(file, ".jsonl");
	if (runner === "cursor") {
		if (file.endsWith("store.db")) return path.basename(path.dirname(file));
		const parts = file.split(path.sep);
		const idx = parts.lastIndexOf("agent-transcripts");
		if (idx !== -1 && parts[idx + 1]) return parts[idx + 1] as string;
		return path.basename(file, ".jsonl");
	}
	// Copilot: `<session-state>/<uuid>/events.jsonl` — the directory name is the id.
	if (runner === "copilot") return path.basename(path.dirname(file));
	return file;
}

/**
 * Wrappers the harnesses inject into a user turn that are not things the human
 * typed: reminders the CLI appends, the echo of a slash command's expansion,
 * and the stdout of a local command. Left in, they'd dominate both the titles
 * and the digest with machinery.
 */
const NOISE_PATTERNS = [
	/<system-reminder>[\s\S]*?<\/system-reminder>/g,
	/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
	/<command-message>[\s\S]*?<\/command-message>/g,
	/<command-args>[\s\S]*?<\/command-args>/g,
	/<command-name>[\s\S]*?<\/command-name>/g,
];

function stripNoise(text: string): string {
	let out = text;
	for (const pattern of NOISE_PATTERNS) out = out.replace(pattern, "");
	return out.trim();
}

/** Cursor wraps the human's words in `<user_query>`; pull them out for titles. */
function extractUserQuery(text: string): string {
	const match = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i.exec(text);
	return match ? match[1].trim() : text;
}

/**
 * The prose of a message's content. Both harnesses use the same block shape,
 * and everything that isn't a `text` block — `tool_use`, `tool_result`,
 * `thinking`, images — is deliberately dropped: it's the bulk of the file and
 * it describes work the new workflow is going to do again anyway.
 */
function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const typed = block as Record<string, unknown>;
		if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
	}
	return parts.join("\n");
}

interface Turn {
	role: "user" | "assistant";
	text: string;
}

/**
 * Copilot's `{"type":"user.message"|"assistant.message","data":{"content":…}}`.
 * Only the plain `content` is the prose (`transformedContent` is the model's view,
 * with the CLI's `<current_datetime>` wrapper). A subagent's messages are not the
 * operator's conversation: they carry a top-level `agentId` on the envelope, and
 * an assistant one also `data.parentToolCallId`. An assistant message that only
 * requests tools has empty `content` and is dropped with every other empty one.
 */
function copilotTurn(obj: Record<string, unknown>): Turn | null {
	if (typeof obj.agentId === "string" && obj.agentId !== "") return null;
	const data = obj.data as Record<string, unknown> | undefined;
	if (!data || typeof data.content !== "string") return null;
	if (typeof data.parentToolCallId === "string" && data.parentToolCallId !== "") return null;
	const text = stripNoise(data.content);
	if (!text) return null;
	return { role: obj.type === "user.message" ? "user" : "assistant", text };
}

/**
 * One conversation turn out of a parsed transcript line, or null when the line
 * carries no prose (a tool result, a mode change, an all-thinking assistant
 * turn, a sidechain's message).
 *
 * The two harnesses disagree only on where the role lives: claude puts it in the
 * record's `type`, free-code wraps every message in `type:"message"` and puts
 * the role on the message.
 */
export function turnOfLine(obj: Record<string, unknown>): Turn | null {
	// Codex rollouts also contain developer instructions, tool calls and
	// reasoning. Only include the public message blocks, once per turn.
	if (obj.type === "response_item") {
		const p = obj.payload as Record<string, unknown> | undefined;
		if (p?.type !== "message" || (p.role !== "user" && p.role !== "assistant") || !Array.isArray(p.content)) return null;
		const kind = p.role === "user" ? "input_text" : "output_text";
		const text = p.content.filter(c => c?.type === kind && typeof c.text === "string")
			.map(c => c.text.trim()).filter(t => !/^<(environment_context|permissions instructions|skills_instructions)>/.test(t))
			.join("\n");
		return text ? { role: p.role, text } : null;
	}
	if (typeof obj.type === "string" && (obj.type === "user.message" || obj.type === "assistant.message")) return copilotTurn(obj);
	// Sidechain = a subagent's conversation, not the one the operator had. Meta =
	// something the CLI injected into the thread on the user's behalf.
	if (obj.isSidechain === true || obj.isMeta === true) return null;
	const message = obj.message as Record<string, unknown> | undefined;
	if (!message) return null;
	// Claude/free-code put the role in `type`; Cursor Agent puts it at the top level.
	const role =
		obj.type === "user" || obj.type === "assistant"
			? obj.type
			: obj.role === "user" || obj.role === "assistant"
				? obj.role
				: message.role;
	if (role !== "user" && role !== "assistant") return null;
	const text = stripNoise(extractUserQuery(textOfContent(message.content)));
	if (!text) return null;
	return { role, text };
}

/** First non-empty line of `text`, trimmed to `max` with an ellipsis. */
function oneLine(text: string, max: number): string {
	const line = text.split("\n").find((candidate) => candidate.trim() !== "")?.trim() ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The hub's own `promptTemplate` (see `createWorkflow`), which is the first
 * "user" turn of every session a workflow ever ran. Those sessions are listed —
 * turning a previous run into a new workflow is a real thing to want — but
 * titled by their first turn they all read "You are the agent of a workflow in
 * The Target Project named …", i.e. a list of identical rows. The hub wrote that
 * sentence, so it can recognise it and show the workflow's name instead.
 */
const WORKFLOW_PROMPT = /^You are the agent of a workflow in The Target Project named "(.+?)"\./;

/**
 * Title for a conversation, from the first thing said in it. A first line with
 * no letter or digit (`{`, `[`, a lone fence) says nothing, as when the first
 * prompt was pasted JSON; then the whole text is collapsed onto one line, and
 * when even that has nothing readable the result is "" so callers fall back.
 */
function titleOf(text: string): string {
	const workflow = WORKFLOW_PROMPT.exec(text);
	if (workflow) return oneLine(`Workflow "${workflow[1]}"`, MAX_TITLE_CHARS);
	const first = oneLine(text, MAX_TITLE_CHARS);
	if (READABLE.test(first)) return first;
	const collapsed = oneLine(text.replace(/\s+/g, " "), MAX_TITLE_CHARS);
	return READABLE.test(collapsed) ? collapsed : "";
}

const READABLE = /[\p{L}\p{N}]/u;

/**
 * Reads the label for one transcript off the head of the file: the workdir (from
 * any record's `cwd`) and a title (the first human turn). Reads a chunk at a
 * time and stops as soon as it has both, or at `HEAD_MAX_BYTES` — see there for
 * why it doesn't stop at the first chunk. Both are still optional: a transcript
 * that genuinely never says where it ran yields no workdir (which is what makes
 * it unadoptable), and the caller falls back to the file name for the title.
 */
function readHead(file: string): { workdir: string | null; title: string | null } {
	const head: { workdir: string | null; title: string | null } = { workdir: null, title: null };
	const take = (line: string): void => {
		if (!line.trim()) return;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			// A malformed line is simply skipped — as is the final one at the ceiling,
			// which is cut mid-record by the byte cap rather than by the writer.
			return;
		}
		if (obj.type === "session_meta") {
			const cwd = (obj.payload as Record<string, unknown> | undefined)?.cwd;
			if (typeof cwd === "string") head.workdir = cwd;
		}
		if (!head.workdir && typeof obj.cwd === "string" && obj.cwd !== "") head.workdir = obj.cwd;
		// Cursor's system init line carries the workspace path as `cwd`.
		if (!head.workdir && obj.type === "system" && typeof obj.cwd === "string" && obj.cwd !== "") head.workdir = obj.cwd;
		// Copilot's session.start records where the session began.
		if (!head.workdir && obj.type === "session.start") {
			const context = (obj.data as Record<string, unknown> | undefined)?.context as Record<string, unknown> | undefined;
			if (typeof context?.cwd === "string" && context.cwd !== "") head.workdir = context.cwd;
		}
		if (!head.title) {
			const turn = turnOfLine(obj);
			if (turn?.role === "user") head.title = titleOf(turn.text);
		}
	};
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch {
		return head;
	}
	try {
		const buffer = Buffer.alloc(HEAD_CHUNK_BYTES);
		// Chunk boundaries fall wherever they fall: mid-character, which is what the
		// decoder carries across, and mid-record, which is what `pending` carries —
		// a line is only parsed once a newline has completed it, or at EOF, where
		// the file may simply end without one.
		const decoder = new StringDecoder("utf8");
		let pending = "";
		let read = 0;
		while (read < HEAD_MAX_BYTES && !(head.workdir && head.title)) {
			const got = fs.readSync(fd, buffer, 0, Math.min(buffer.length, HEAD_MAX_BYTES - read), read);
			if (got === 0) {
				take(pending + decoder.end());
				break;
			}
			read += got;
			const lines = (pending + decoder.write(buffer.subarray(0, got))).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) take(line);
		}
	} catch {
		// Whatever was read before the failure still labels the row.
	} finally {
		fs.closeSync(fd);
	}
	return head;
}

/** `~/.cursor/chats/<hash>/<chatId>/` for a transcript file or chat id. */
function cursorChatDirFor(runner: PublishableRunner, file: string, sessionId: string): string | null {
	if (runner !== "cursor") return null;
	if (file.endsWith("store.db")) return path.dirname(file);
	const parts = file.split(path.sep);
	const idx = parts.lastIndexOf("agent-transcripts");
	if (idx !== -1 && parts[idx + 1]) {
		const chatId = parts[idx + 1] as string;
		const fromTranscript = path.join(os.homedir(), ".cursor", "chats");
		let projectDirs: fs.Dirent[];
		try {
			projectDirs = fs.readdirSync(fromTranscript, { withFileTypes: true });
		} catch {
			return null;
		}
		for (const project of projectDirs) {
			if (!project.isDirectory()) continue;
			const chatDir = path.join(fromTranscript, project.name, chatId);
			try {
				if (fs.statSync(chatDir).isDirectory()) return chatDir;
			} catch {
				// Not under this project hash.
			}
		}
	}
	// Fall back to a direct lookup by session id.
	const root = path.join(os.homedir(), ".cursor", "chats");
	let projectDirs: fs.Dirent[];
	try {
		projectDirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const project of projectDirs) {
		if (!project.isDirectory()) continue;
		const chatDir = path.join(root, project.name, sessionId);
		try {
			if (fs.statSync(chatDir).isDirectory()) return chatDir;
		} catch {
			// Not under this project hash.
		}
	}
	return null;
}

/**
 * A YAML scalar as `workspace.yaml` writes it: plain, single-quoted (`''`
 * escapes a quote) or double-quoted. Anything fancier (block scalars) reads as
 * absent rather than as garbage. Deliberately not a YAML parser.
 */
function yamlScalar(raw: string): string | null {
	const value = raw.trim();
	if (!value || value.startsWith("|") || value.startsWith(">")) return null;
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (typeof parsed === "string") return parsed;
		} catch {
			// Not valid JSON escaping: use the text between the quotes.
		}
		return value.slice(1, -1);
	}
	return value;
}

/** The indented lines after a `|`/`>` header, trimmed and joined by newlines; null when there are none. */
function blockScalar(lines: string[], from: number): string | null {
	const body: string[] = [];
	for (const line of lines.slice(from)) {
		if (line.trim() !== "" && !/^\s/.test(line)) break;
		body.push(line.trim());
	}
	const joined = body.join("\n").trim();
	return joined || null;
}

/** `cwd` and `name` from a Copilot session's `workspace.yaml` (next to `events.jsonl`); nulls when absent. */
function readCopilotWorkspace(eventsFile: string): { workdir: string | null; title: string | null } {
	let text: string;
	try {
		text = fs.readFileSync(path.join(path.dirname(eventsFile), "workspace.yaml"), "utf8");
	} catch {
		return { workdir: null, title: null };
	}
	const out: { workdir: string | null; title: string | null } = { workdir: null, title: null };
	const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
	for (const [index, line] of lines.entries()) {
		const match = /^(cwd|name):(.*)$/.exec(line);
		if (!match) continue;
		const raw = (match[2] ?? "").trim();
		// A block scalar (`name: |-`) carries its text on the indented lines below;
		// Copilot writes one when the first prompt was multi-line, e.g. JSON.
		const value = /^[|>]/.test(raw) ? blockScalar(lines, index + 1) : yamlScalar(raw);
		if (!value) continue;
		if (match[1] === "cwd") out.workdir = value;
		else out.title = value;
	}
	return out;
}

/** Title for a session that never said anything readable: where it ran, else its id / file name. */
function fallbackTitle(runner: PublishableRunner, file: string, workdir: string | null): string {
	if (runner !== "copilot") return path.basename(file, ".jsonl");
	const dir = workdir ? path.basename(workdir.replace(/[\\/]+$/, "")) : "";
	return dir ? `Session in ${dir}` : sessionIdOf(runner, file);
}

function summarize(runner: PublishableRunner, entry: FileEntry): ConversationSummary {
	let head: { workdir: string | null; title: string | null };
	if (runner === "copilot") {
		const meta = readCopilotWorkspace(entry.file);
		const named = meta.title ? titleOf(meta.title) : null;
		// workspace.yaml answers both questions for a normal session; the events
		// head (session.start's cwd, the first user turn) only fills what it lacks.
		head = meta.workdir && named ? { workdir: meta.workdir, title: named } : readHead(entry.file);
		if (meta.workdir) head = { ...head, workdir: meta.workdir };
		if (named) head = { ...head, title: named };
	} else {
		head = readHead(entry.file);
	}
	if (runner === "cursor") {
		const sessionId = sessionIdOf(runner, entry.file);
		const chatDir = cursorChatDirFor(runner, entry.file, sessionId);
		if (chatDir) {
			const meta = readCursorMeta(chatDir);
			if (!head.workdir && meta.workdir) head = { ...head, workdir: meta.workdir };
			if (!head.title && meta.title) head = { ...head, title: meta.title };
		}
	}
	return {
		runner,
		sessionId: sessionIdOf(runner, entry.file),
		path: entry.file,
		workdir: head.workdir,
		title: head.title || fallbackTitle(runner, entry.file, head.workdir),
		updatedAt: new Date(entry.mtimeMs).toISOString(),
		sizeBytes: entry.size,
	};
}

/**
 * This harness's conversations on this machine, newest first, with `total`
 * saying how many exist.
 *
 * `total` is not decoration: when the ceiling clips the list, the caller has to
 * be able to say so rather than present a partial list as the whole truth —
 * "your conversation isn't here" and "your conversation is here but I didn't
 * show it" are very different answers for whoever is looking for one.
 */
export function listConversations(runner: PublishableRunner): {
	conversations: ConversationSummary[];
	total: number;
} {
	const entries = indexFiles(runner);
	return {
		conversations: entries.slice(0, MAX_CONVERSATIONS).map((entry) => summarize(runner, entry)),
		total: entries.length,
	};
}

/**
 * The conversation `sessionId` names, or null if this harness has no such
 * transcript.
 *
 * Resolving through the index rather than trusting the id is what makes the id
 * safe to take from a request: a free-code session id is an absolute path, so
 * without this an arbitrary path could be handed to the digest reader or to the
 * terminal launcher. Only files actually enumerated under the harness's own
 * session roots can be named.
 */
export function findConversation(runner: PublishableRunner, sessionId: string): ConversationSummary | null {
	const entry = indexFiles(runner).find((candidate) => sessionIdOf(runner, candidate.file) === sessionId);
	return entry ? summarize(runner, entry) : null;
}

/** Every prose turn of a transcript, in order. */
function readTurns(file: string): Turn[] {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const turns: Turn[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const turn = turnOfLine(JSON.parse(line) as Record<string, unknown>);
			if (turn) turns.push(turn);
		} catch {
			// Malformed / half-written line: skip it, like transcript.ts does.
		}
	}
	return turns;
}

/** One turn as it appears in the preview, capped so no single message dominates. */
function renderTurn(turn: Turn): string {
	const speaker = turn.role === "user" ? "User" : "Assistant";
	if (turn.text.length <= MAX_TURN_CHARS) return `${speaker}: ${turn.text}`;
	return `${speaker}: ${turn.text.slice(0, MAX_TURN_CHARS)}\n[… turn truncated in this preview …]`;
}

/**
 * The last `tailTurns` prose turns of a conversation, for the operator to
 * confirm they picked the right one.
 *
 * The tail rather than the head, because what you check before continuing a
 * conversation is where it GOT TO. This never reaches an agent — the workflow
 * resumes the real transcript — so trimming here loses nothing.
 */
export function readConversationPreview(
	conversation: ConversationSummary,
	tailTurns: number = DEFAULT_PREVIEW_TURNS,
): ConversationPreview {
	const turns = readTurns(conversation.path);
	const shown = turns.slice(Math.max(0, turns.length - tailTurns));
	const omitted = turns.length - shown.length;
	const lines = shown.map(renderTurn);
	const body = lines.length > 0 ? lines.join("\n\n") : "(no prose turns found in this transcript)";
	const head =
		omitted > 0
			? `[… ${omitted} earlier turn(s) not shown. The workflow resumes this conversation in full — this is only the tail, so you can check it's the right one …]\n\n`
			: "";
	return { text: `${head}${body}`, turns: turns.length, shownTurns: shown.length };
}

/**
 * Whether a workflow can be created to run on `conversation`, and with which
 * working directory.
 *
 * The one hard requirement is the workdir: the workflow's agent must run where
 * the conversation ran, or the harness won't find the session to resume (claude
 * derives `~/.claude/projects/<slug>` from the cwd) and the work would continue
 * in the wrong repo. A transcript that never recorded a `cwd` therefore cannot
 * be adopted — the alternative is guessing a directory and finding out at step
 * 1, on the operator's real conversation.
 *
 * For `copilot` the requirement is about consistency rather than lookup: a
 * resumed Copilot session is found by its uuid from any directory and keeps
 * running in the cwd it was CREATED in, ignoring the invoking one. The workflow
 * still has to be told that same directory, though, because the hub keys its
 * per-workdir lock (flock) and the docker bind mount on it — a workdir the
 * session doesn't actually run in would lock and mount the wrong tree.
 *
 * The runner is not checked here because it isn't a question: the conversation
 * knows which harness wrote it, and the caller takes it from `conversation.runner`
 * rather than offering a choice.
 */
export function adoptability(conversation: ConversationSummary): Adoptability {
	if (!conversation.workdir) {
		return {
			ok: false,
			workdir: null,
			reason:
				"this conversation's transcript doesn't record the directory it ran in, so the workflow has nowhere to resume it from",
		};
	}
	return { ok: true, workdir: conversation.workdir, reason: null };
}

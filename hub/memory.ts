/**
 * The Target memory: the operator's standing rules for Target workflows, kept
 * as Markdown files under `targetDir()/memory/` (docs/memory.md).
 *
 * One file per name (`workflows.md` in v1). Every agent reads it; only the
 * build-workflow and create-workflow skills (after the operator approved the
 * exact line) and the operator in Catalog → Memory write it. This module is the
 * store: it creates the folder from the repo seed, reads and parses sections,
 * applies section operations, saves whole files, and keeps a history of every
 * write that can be restored.
 *
 * Rules the store enforces, whoever the caller is:
 * - names match NAME_RE; nothing outside the memory folder is read or written,
 *   and no symlink is followed;
 * - every write names the version it was based on (`baseVersion`); a stale one
 *   is a 409 carrying the current version;
 * - the six fixed level-2 headings stay, once each and in their order;
 * - the file stays at or below 24 KiB (413); reads warn above 20 KiB;
 * - every write first copies the current file into `.history/<name>/` with a
 *   JSON sidecar `{ at, source, reason, version }`; the last 100 are kept;
 * - writes are atomic (temp file + rename), UTF-8 with `\n` line ends.
 *
 * Only node builtins, `config.ts` (targetDir) and `repo-paths.ts` (repoRoot)
 * are imported, so `scripts/install.ts` can call `ensureMemory()` too.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { targetDir } from "./config.ts";
import { repoRoot } from "./repo-paths.ts";

/** A memory file name: lowercase letters, digits and dashes, 1–40 characters. */
export const MEMORY_NAME_RE = /^[a-z0-9-]{1,40}$/;
/** A write that would make the file larger than this is refused (413). */
export const MEMORY_MAX_BYTES = 24 * 1024;
/** Reads and writes carry a warning above this size. */
export const MEMORY_WARN_BYTES = 20 * 1024;
/** History entries kept per file; older ones are pruned. */
export const MEMORY_HISTORY_LIMIT = 100;
/** The longest `reason` a write may carry. */
export const MEMORY_REASON_MAX = 500;
/** The most operations one PATCH may carry. */
export const MEMORY_MAX_OPS = 50;

/** The fixed level-2 headings, in their order. A write that removes one is refused. */
export const FIXED_HEADINGS = [
	"Hard rules",
	"Agent settings",
	"Roles → templates and pipelines",
	"When a pipeline or template is missing",
	"Lessons",
	"Projects",
] as const;

/** The level-2 section whose missing `### <name>` subsections an `append` creates. */
const SUBSECTION_PARENT = "Projects";

/** Who may write with section operations. */
export const MEMORY_WRITE_SOURCES = ["build-workflow", "create-workflow", "ui"] as const;
export type MemoryWriteSource = (typeof MEMORY_WRITE_SOURCES)[number];
/** Sources that must carry `operatorApproved: true` (D3). */
const SKILL_SOURCES: readonly string[] = ["build-workflow", "create-workflow"];
/** Every source a history entry can name: the write sources plus a restore. */
export type MemoryHistorySource = MemoryWriteSource | "restore";

const HISTORY_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-z-]{1,40}$/;
/** Length of the timestamp part of a history id (`2026-12-13T10-15-30.123Z`). */
const STAMP_LENGTH = 24;

/** A refusal with the HTTP status the routes answer it with. */
export class MemoryError extends Error {
	readonly status: number;
	readonly code: string;
	readonly extra: Record<string, unknown>;
	constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
		super(message);
		this.name = "MemoryError";
		this.status = status;
		this.code = code;
		this.extra = extra;
	}

	/** The JSON body of the refusal: `{ error, message, ...extra }`. */
	body(): Record<string, unknown> {
		return { error: this.code, message: this.message, ...this.extra };
	}
}

export interface MemorySection {
	/** `Agent settings` for a level-2 section, `Projects / <project>` for a level-3 one. */
	heading: string;
	level: 2 | 3;
	/** The Markdown under the heading (a level-2 section includes its subsections), trimmed. */
	text: string;
}

export interface MemoryRead {
	name: string;
	version: string;
	bytes: number;
	/** The whole file, or only the requested section (heading included) when one was asked for. */
	content: string;
	sections: MemorySection[];
	/** Set when a section was asked for. */
	section?: string;
	warning?: string;
}

export interface MemoryFileSummary {
	name: string;
	bytes: number;
	updatedAt: string;
	version: string;
}

export interface MemoryHistoryEntry {
	id: string;
	at: string;
	source: string;
	reason: string;
	/** Version of the content saved in this entry (the file as it was before that write). */
	version: string;
}

export interface MemoryWriteResult extends MemoryRead {
	/** The history entry the write added (the content it replaced). */
	historyId: string;
}

export interface MemoryOp {
	action: "append" | "replace" | "remove";
	section: string;
	find?: string;
	text?: string;
}

// --- paths ---------------------------------------------------------------

/** `targetDir()/memory`. */
export function memoryDir(): string {
	return path.join(targetDir(), "memory");
}

/** The seeds shipped with the repository: `<repo>/memory/`. */
export function memorySeedDir(): string {
	return path.join(repoRoot(), "memory");
}

export function isValidMemoryName(name: unknown): name is string {
	return typeof name === "string" && MEMORY_NAME_RE.test(name);
}

function assertName(name: unknown): asserts name is string {
	if (!isValidMemoryName(name)) {
		throw new MemoryError(400, "invalid_name", "A memory name is 1 to 40 lowercase letters, digits or dashes (for example `workflows`).");
	}
}

/** The memory folder, refusing a symlink in its place. Null when it does not exist. */
function existingMemoryDir(): string | null {
	const dir = memoryDir();
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new MemoryError(500, "unsafe_memory_dir", `${dir} is not a plain directory; the hub does not follow links there.`);
	}
	return dir;
}

function memoryFile(name: string): string {
	return path.join(memoryDir(), `${name}.md`);
}

/** Refuse a symlink (or anything but a directory) where the memory keeps a folder. A missing one is fine. */
function assertPlainDir(dir: string): void {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new MemoryError(500, "unsafe_memory_dir", `${dir} is not a plain directory; the hub does not follow links in the memory folder.`);
	}
}

/**
 * `memory/.history/<name>/`, each level checked not to be a link before it is
 * read or written (and created, mode 0700, when `create` is set).
 */
function historyDir(name: string, create = false): string {
	const root = path.join(memoryDir(), ".history");
	const dir = path.join(root, name);
	assertPlainDir(memoryDir());
	assertPlainDir(root);
	assertPlainDir(dir);
	if (create) {
		mkdirPrivate(root);
		mkdirPrivate(dir);
	}
	return dir;
}

function chmodQuiet(target: string, mode: number): void {
	try {
		fs.chmodSync(target, mode);
	} catch {
		// A filesystem without POSIX modes keeps the safest mode it supports.
	}
}

function mkdirPrivate(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodQuiet(dir, 0o700);
}

/** Write `content` to `file` through a temp file in the same folder and a rename. */
function writeAtomic(file: string, content: string): void {
	const dir = path.dirname(file);
	const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
	try {
		fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/**
 * Read a regular file without following a symlink. Null when it does not exist.
 */
function readPlainFile(file: string): { content: string; stat: fs.Stats } | null {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new MemoryError(400, "not_a_regular_file", `${path.basename(file)} is not a regular file; the hub does not follow links in the memory folder.`);
	}
	return { content: fs.readFileSync(file, "utf8"), stat };
}

// --- install and boot ----------------------------------------------------

/**
 * Create `targetDir()/memory/` (mode 0700) and copy each seed `<repo>/memory/<name>.md`
 * whose file is missing. An existing file is never touched. Called at hub boot
 * and by `scripts/install.ts`. Returns the names it created.
 */
export function ensureMemory(options: { seedDir?: string } = {}): { dir: string; created: string[] } {
	const seedDir = options.seedDir ?? memorySeedDir();
	const seeds = fs
		.readdirSync(seedDir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md") && isValidMemoryName(entry.name.slice(0, -3)))
		.map((entry) => entry.name);
	if (seeds.length === 0) throw new Error(`no memory seed in ${seedDir}`);
	const dir = memoryDir();
	// Checked before the mkdir: its chmod would otherwise change a linked folder's target.
	assertPlainDir(dir);
	mkdirPrivate(dir);
	existingMemoryDir();
	const created: string[] = [];
	for (const seed of seeds) {
		const content = normalizeContent(fs.readFileSync(path.join(seedDir, seed), "utf8"));
		try {
			// `wx`: create only. A file already there (or one that appears meanwhile) is kept.
			fs.writeFileSync(path.join(dir, seed), content, { encoding: "utf8", mode: 0o600, flag: "wx" });
			created.push(seed.slice(0, -3));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
	return { dir, created };
}

// --- parsing -------------------------------------------------------------

/** sha256 of the content, first 16 hex characters. */
export function memoryVersion(content: string): string {
	return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

function byteLength(content: string): number {
	return Buffer.byteLength(content, "utf8");
}

/** `\r\n` and lone `\r` become `\n`, and the text ends with one `\n`. */
export function normalizeContent(content: string): string {
	const unix = content.replace(/\r\n?/g, "\n");
	return unix.endsWith("\n") ? unix : `${unix}\n`;
}

interface ParsedSection {
	level: 2 | 3;
	title: string;
	/** Lines under the heading up to the next level-2 or level-3 heading. */
	body: string[];
}

interface ParsedMemory {
	preamble: string[];
	sections: ParsedSection[];
}

const HEADING_RE = /^(#{2,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_RE = /^(`{3,}|~{3,})/;

function normalizeTitle(title: string): string {
	return title.trim().replace(/\s+/g, " ");
}

/** Split the file into the text before the first `## ` heading and its `##`/`###` sections. Fenced code is not parsed. */
function parseMemory(content: string): ParsedMemory {
	const lines = content.replace(/\r\n?/g, "\n").split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const parsed: ParsedMemory = { preamble: [], sections: [] };
	let fence: string | null = null;
	for (const line of lines) {
		const fenceMatch = FENCE_RE.exec(line);
		if (fence !== null) {
			if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
		} else if (fenceMatch) {
			fence = fenceMatch[1];
		} else {
			const heading = HEADING_RE.exec(line);
			// A `###` before the first `##` is part of the preamble.
			if (heading && (heading[1].length === 2 || parsed.sections.length > 0)) {
				parsed.sections.push({ level: heading[1].length as 2 | 3, title: normalizeTitle(heading[2]), body: [] });
				continue;
			}
		}
		const current = parsed.sections[parsed.sections.length - 1];
		(current ? current.body : parsed.preamble).push(line);
	}
	return parsed;
}

function isBlank(line: string): boolean {
	return line.trim() === "";
}

/** Drop leading and trailing blank lines. */
function trimLines(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && isBlank(lines[start])) start++;
	while (end > start && isBlank(lines[end - 1])) end--;
	return lines.slice(start, end);
}

function headingLine(section: ParsedSection): string {
	return `${"#".repeat(section.level)} ${section.title}`;
}

function sectionBlock(section: ParsedSection): string {
	const body = trimLines(section.body);
	return body.length > 0 ? `${headingLine(section)}\n\n${body.join("\n")}` : headingLine(section);
}

/**
 * The canonical text: the preamble, then each heading followed by one blank
 * line and its body, sections separated by one blank line, one final `\n`.
 * Section operations write this form, so applying an operation and then its
 * inverse gives back the same bytes (and version).
 */
function serializeMemory(parsed: ParsedMemory): string {
	const blocks: string[] = [];
	const preamble = trimLines(parsed.preamble);
	if (preamble.length > 0) blocks.push(preamble.join("\n"));
	for (const section of parsed.sections) blocks.push(sectionBlock(section));
	return `${blocks.join("\n\n")}\n`;
}

/** Index range [start, end) of the sections that belong to the level-2 section at `index`. */
function blockEnd(sections: ParsedSection[], index: number): number {
	let end = index + 1;
	while (end < sections.length && sections[end].level === 3) end++;
	return end;
}

/** The parent level-2 title of each section (a level-2 section is its own parent). */
function parentTitles(sections: ParsedSection[]): string[] {
	const parents: string[] = [];
	let parent = "";
	for (const section of sections) {
		if (section.level === 2) parent = section.title;
		parents.push(parent);
	}
	return parents;
}

function publicSections(parsed: ParsedMemory): MemorySection[] {
	const parents = parentTitles(parsed.sections);
	return parsed.sections.map((section, index) => {
		if (section.level === 3) {
			return { heading: `${parents[index]} / ${section.title}`, level: 3, text: trimLines(section.body).join("\n") };
		}
		const block = parsed.sections.slice(index, blockEnd(parsed.sections, index));
		const own = trimLines(section.body);
		const parts = [own.join("\n"), ...block.slice(1).map(sectionBlock)].filter((part) => part !== "");
		return { heading: section.title, level: 2, text: parts.join("\n\n") };
	});
}

/** The `##`/`###` sections of a memory text: `{ heading, level, text }`. */
export function memorySections(content: string): MemorySection[] {
	return publicSections(parseMemory(content));
}

/** Split `Projects / <project>` into its parent and subsection; a plain heading has no child. */
function splitSectionPath(section: string): { parent: string; child: string | null } {
	const match = /^(.*?)\s+\/\s+(.*)$/.exec(section.trim());
	if (!match) return { parent: normalizeTitle(section), child: null };
	return { parent: normalizeTitle(match[1]), child: normalizeTitle(match[2]) };
}

/**
 * Where `section` is in `sections`: its index, or `missing` (with the index a new
 * subsection would be inserted at) when only the `### ` part is absent. Throws
 * `describe`-prefixed errors otherwise.
 */
function locateSection(
	sections: ParsedSection[],
	section: string,
	describe: string,
): { index: number } | { missing: true; insertAt: number; parent: string; child: string } {
	const { parent, child } = splitSectionPath(section);
	const parents = sections.map((s, i) => ({ s, i })).filter(({ s }) => s.level === 2 && s.title === parent);
	if (parents.length === 0) {
		throw new MemoryError(400, "unknown_section", `${describe}: there is no section \`## ${parent}\`.`);
	}
	if (parents.length > 1) {
		throw new MemoryError(400, "ambiguous_section", `${describe}: \`## ${parent}\` appears ${parents.length} times; fix the file in Catalog → Memory first.`);
	}
	const parentIndex = parents[0].i;
	if (child === null) return { index: parentIndex };
	const end = blockEnd(sections, parentIndex);
	const matches: number[] = [];
	for (let i = parentIndex + 1; i < end; i++) if (sections[i].title === child) matches.push(i);
	if (matches.length > 1) {
		throw new MemoryError(400, "ambiguous_section", `${describe}: \`### ${child}\` appears ${matches.length} times under \`## ${parent}\`.`);
	}
	if (matches.length === 1) return { index: matches[0] };
	return { missing: true, insertAt: end, parent, child };
}

function isListItem(line: string): boolean {
	return /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
}

/** Indexes (in `body`) of the lines equal to `find`, compared without surrounding spaces. */
function matchingLines(body: string[], find: string): number[] {
	const wanted = find.trim();
	const found: number[] = [];
	body.forEach((line, index) => {
		if (line.trim() === wanted) found.push(index);
	});
	return found;
}

function opLabel(index: number, op: Partial<MemoryOp>): string {
	const action = typeof op.action === "string" ? op.action : "op";
	const where = typeof op.section === "string" && op.section.trim() !== "" ? ` in '${op.section.trim()}'` : "";
	return `op ${index} (${action}${where})`;
}

function opError(index: number, op: Partial<MemoryOp>, message: string, code = "invalid_op"): MemoryError {
	return new MemoryError(400, code, `${opLabel(index, op)}: ${message}`, { op: index });
}

/** A one-line text: no line break, not empty, not a heading. */
function readLine(index: number, op: Partial<MemoryOp>, field: "find" | "text"): string {
	const value = op[field];
	if (typeof value !== "string" || value.trim() === "") throw opError(index, op, `\`${field}\` is required and must be text.`);
	if (/[\r\n]/.test(value)) throw opError(index, op, `\`${field}\` must be a single line; send one operation per line.`);
	if (/^\s{0,3}#{1,6}(?:\s|$)/.test(value)) {
		throw opError(
			index,
			op,
			`\`${field}\` is a heading. Section operations change lines inside a section; headings are not added or removed this way, and the fixed sections (${FIXED_HEADINGS.map((h) => `## ${h}`).join(", ")}) can never be removed.`,
			"fixed_heading",
		);
	}
	// A code fence opened (or closed) by an operation would turn every heading
	// after it into code: the project subsections below would vanish from the
	// sections, and later appends would add duplicates nobody can see.
	if (/^\s{0,3}(?:`{3,}|~{3,})/.test(value)) {
		throw opError(index, op, `\`${field}\` starts a code fence (\`\`\`\` or ~~~). Section operations cannot add or remove fences; edit fenced text in Catalog → Memory.`);
	}
	return value.replace(/\s+$/, "");
}

function normalizeOp(index: number, raw: unknown): MemoryOp {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw opError(index, {}, "each operation is an object { action, section, find?, text? }.");
	const op = raw as Partial<MemoryOp>;
	if (op.action !== "append" && op.action !== "replace" && op.action !== "remove") {
		throw opError(index, op, "`action` must be append, replace or remove.");
	}
	if (typeof op.section !== "string" || op.section.trim() === "") throw opError(index, op, "`section` is required (a heading such as `Agent settings` or `Projects / <project>`).");
	if (/[\r\n]/.test(op.section)) throw opError(index, op, "`section` must be a single line.");
	return {
		action: op.action,
		section: op.section.trim(),
		find: op.action === "append" ? undefined : readLine(index, op, "find"),
		text: op.action === "remove" ? undefined : readLine(index, op, "text"),
	};
}

/**
 * Apply section operations to a memory text and return the new (canonical) text.
 * All or nothing: the first failing operation throws a 400 naming its index.
 *
 * - `append` adds `text` after the last line of `section` (before its subsections);
 *   a missing `Projects / <project>` subsection is created at the end of Projects.
 * - `replace` swaps the one line equal to `find` in `section` for `text`.
 * - `remove` deletes the one line equal to `find`; a subsection left empty goes too.
 */
export function applyMemoryOps(content: string, rawOps: unknown): string {
	if (!Array.isArray(rawOps) || rawOps.length === 0) {
		throw new MemoryError(400, "invalid_op", "`ops` must be a non-empty list of { action, section, find?, text? }.");
	}
	if (rawOps.length > MEMORY_MAX_OPS) {
		throw new MemoryError(400, "invalid_op", `At most ${MEMORY_MAX_OPS} operations per write.`);
	}
	const ops = rawOps.map((raw, index) => normalizeOp(index, raw));
	const parsed = parseMemory(content);
	const sections = parsed.sections;
	ops.forEach((op, index) => {
		const place = locateSection(sections, op.section, opLabel(index, op));
		if ("missing" in place) {
			if (op.action !== "append") throw opError(index, op, `there is no subsection \`### ${place.child}\` under \`## ${place.parent}\`.`, "unknown_section");
			if (place.parent !== SUBSECTION_PARENT) {
				throw opError(
					index,
					op,
					`there is no subsection \`### ${place.child}\` under \`## ${place.parent}\`. Only \`${SUBSECTION_PARENT} / <project>\` subsections are created by an append.`,
					"unknown_section",
				);
			}
			if (place.child.length > 120) throw opError(index, op, "a project subsection name is at most 120 characters.");
			sections.splice(place.insertAt, 0, { level: 3, title: place.child, body: [op.text as string] });
			return;
		}
		const target = sections[place.index];
		if (op.action === "append") {
			let last = target.body.length - 1;
			while (last >= 0 && isBlank(target.body[last])) last--;
			const insert = last >= 0 && !isListItem(target.body[last]) ? ["", op.text as string] : [op.text as string];
			target.body.splice(last + 1, 0, ...insert);
			return;
		}
		const found = matchingLines(target.body, op.find as string);
		if (found.length === 0) throw opError(index, op, `no line equal to \`${op.find}\` in that section.`);
		if (found.length > 1) throw opError(index, op, `the line \`${op.find}\` appears ${found.length} times in that section; it must appear exactly once.`);
		if (op.action === "replace") {
			target.body[found[0]] = op.text as string;
			return;
		}
		target.body.splice(found[0], 1);
		if (target.level === 3 && trimLines(target.body).length === 0) sections.splice(place.index, 1);
	});
	return serializeMemory(parsed);
}

// --- validation ----------------------------------------------------------

/** Refuse a text that lost, repeated or reordered a fixed heading (400), or is over the cap (413). */
export function checkMemoryContent(content: string): void {
	const titles = parseMemory(content)
		.sections.filter((section) => section.level === 2)
		.map((section) => section.title);
	const missing = FIXED_HEADINGS.filter((heading) => !titles.includes(heading));
	const fixedList = FIXED_HEADINGS.map((heading) => `## ${heading}`).join(", ");
	if (missing.length > 0) {
		throw new MemoryError(
			400,
			"fixed_heading_missing",
			`The memory must keep its fixed sections (${fixedList}). Missing: ${missing.map((h) => `## ${h}`).join(", ")}. Nothing was saved.`,
			{ missing },
		);
	}
	const repeated = FIXED_HEADINGS.filter((heading) => titles.filter((title) => title === heading).length > 1);
	if (repeated.length > 0) {
		throw new MemoryError(400, "fixed_heading_repeated", `Each fixed section appears once. Repeated: ${repeated.map((h) => `## ${h}`).join(", ")}. Nothing was saved.`, {
			repeated,
		});
	}
	const order = FIXED_HEADINGS.map((heading) => titles.indexOf(heading));
	if (order.some((position, index) => index > 0 && position < order[index - 1])) {
		throw new MemoryError(400, "fixed_heading_order", `The fixed sections stay in this order: ${fixedList}. Nothing was saved.`);
	}
	const bytes = byteLength(content);
	if (bytes > MEMORY_MAX_BYTES) {
		throw new MemoryError(
			413,
			"memory_too_large",
			`The memory would be ${bytes} bytes; the limit is ${MEMORY_MAX_BYTES} (24 KiB). Condense it first: merge entries that say the same thing and shorten long ones. Nothing was saved.`,
			{ bytes, limit: MEMORY_MAX_BYTES },
		);
	}
}

function sizeWarning(bytes: number): string | undefined {
	if (bytes <= MEMORY_WARN_BYTES) return undefined;
	return `The memory is ${bytes} bytes, above 20 KiB of its 24 KiB limit (${MEMORY_MAX_BYTES} bytes). Condense it before adding more: merge entries that say the same thing and shorten long ones.`;
}

function readReason(raw: unknown): string {
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new MemoryError(400, "reason_required", "`reason` is required: one short sentence saying why the memory changes.");
	}
	const reason = raw.replace(/\s+/g, " ").trim();
	if (reason.length > MEMORY_REASON_MAX) {
		throw new MemoryError(400, "reason_too_long", `\`reason\` is at most ${MEMORY_REASON_MAX} characters.`);
	}
	return reason;
}

function readBaseVersion(raw: unknown): string {
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new MemoryError(400, "base_version_required", "`baseVersion` is required: send the `version` of the memory you read.");
	}
	return raw.trim();
}

function checkBaseVersion(baseVersion: string, current: string): void {
	if (baseVersion !== current) {
		throw new MemoryError(
			409,
			"stale_version",
			`The memory changed since you read it (you sent version ${baseVersion}; it is now ${current}). Read it again and redo the change on the current text.`,
			{ version: current },
		);
	}
}

// --- reading -------------------------------------------------------------

function loadMemory(name: string): { content: string; stat: fs.Stats } {
	assertName(name);
	const dir = existingMemoryDir();
	const file = dir ? readPlainFile(memoryFile(name)) : null;
	if (!file) throw new MemoryError(404, "unknown_memory", `There is no memory file named \`${name}\`.`);
	return file;
}

function readShape(name: string, content: string): MemoryRead {
	const bytes = byteLength(content);
	const warning = sizeWarning(bytes);
	return {
		name,
		version: memoryVersion(content),
		bytes,
		content,
		sections: memorySections(content),
		...(warning ? { warning } : {}),
	};
}

/** The memory files: `{ name, bytes, updatedAt, version }`, by name. */
export function listMemoryFiles(): MemoryFileSummary[] {
	const dir = existingMemoryDir();
	if (!dir) return [];
	const files: MemoryFileSummary[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const name = entry.name.slice(0, -3);
		if (!isValidMemoryName(name)) continue;
		const file = readPlainFile(path.join(dir, entry.name));
		if (!file) continue;
		files.push({ name, bytes: byteLength(file.content), updatedAt: file.stat.mtime.toISOString(), version: memoryVersion(file.content) });
	}
	return files.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Read a memory file: `{ name, version, bytes, content, sections, warning? }`.
 * With `section`, `content` and `sections` hold only that section (its heading
 * included); `version` and `bytes` stay those of the whole file.
 */
export function readMemory(name: string, options: { section?: string | null } = {}): MemoryRead {
	const { content } = loadMemory(name);
	const whole = readShape(name, content);
	const wanted = options.section?.trim();
	if (!wanted) return whole;
	const parsed = parseMemory(content);
	const notFound = () =>
		new MemoryError(404, "unknown_section", `There is no section \`${wanted}\`.`, { sections: whole.sections.map((s) => s.heading) });
	const place = ((): ReturnType<typeof locateSection> => {
		try {
			return locateSection(parsed.sections, wanted, `section '${wanted}'`);
		} catch (err) {
			// For a read, a heading that is not there is a 404, not a bad request.
			if (err instanceof MemoryError && err.code === "unknown_section") throw notFound();
			throw err;
		}
	})();
	if ("missing" in place) throw notFound();
	const section = whole.sections[place.index];
	const own = parsed.sections[place.index];
	return {
		...whole,
		section: section.heading,
		content: section.text ? `${headingLine(own)}\n\n${section.text}\n` : `${headingLine(own)}\n`,
		sections: [section],
	};
}

// --- history -------------------------------------------------------------

function stampOf(at: Date): string {
	return at.toISOString().replace(/:/g, "-");
}

function stampToMs(stamp: string): number {
	const iso = `${stamp.slice(0, 10)}T${stamp.slice(11, 13)}:${stamp.slice(14, 16)}:${stamp.slice(17)}`;
	return Date.parse(iso);
}

/** History ids in the folder, oldest first. */
function historyIds(name: string): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(historyDir(name));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	return entries
		.filter((entry) => entry.endsWith(".json"))
		.map((entry) => entry.slice(0, -5))
		.filter((id) => HISTORY_ID_RE.test(id))
		.sort();
}

function readSidecar(name: string, id: string): MemoryHistoryEntry | null {
	try {
		const file = readPlainFile(path.join(historyDir(name), `${id}.json`));
		if (!file) return null;
		const raw = JSON.parse(file.content) as Record<string, unknown>;
		if (typeof raw.at !== "string" || typeof raw.source !== "string" || typeof raw.version !== "string") return null;
		return { id, at: raw.at, source: raw.source, reason: typeof raw.reason === "string" ? raw.reason : "", version: raw.version };
	} catch {
		return null;
	}
}

/**
 * Save `content` (the file as it is before a write) as a history entry, then
 * prune to the last MEMORY_HISTORY_LIMIT. Entry times strictly increase, so ids
 * sort in the order the writes happened.
 */
function snapshot(name: string, content: string, source: MemoryHistorySource, reason: string): MemoryHistoryEntry {
	const dir = historyDir(name, true);
	const ids = historyIds(name);
	const newest = ids.length > 0 ? stampToMs(ids[ids.length - 1].slice(0, STAMP_LENGTH)) : Number.NEGATIVE_INFINITY;
	const at = new Date(Math.max(Date.now(), Number.isFinite(newest) ? newest + 1 : Date.now()));
	const id = `${stampOf(at)}-${source}`;
	const entry: MemoryHistoryEntry = { id, at: at.toISOString(), source, reason, version: memoryVersion(content) };
	writeAtomic(path.join(dir, `${id}.md`), content);
	writeAtomic(path.join(dir, `${id}.json`), `${JSON.stringify({ at: entry.at, source, reason, version: entry.version }, null, 2)}\n`);
	const all = [...ids, id];
	for (const old of all.slice(0, Math.max(0, all.length - MEMORY_HISTORY_LIMIT))) {
		fs.rmSync(path.join(dir, `${old}.md`), { force: true });
		fs.rmSync(path.join(dir, `${old}.json`), { force: true });
	}
	return entry;
}

/** The history of a memory file, newest first: `[{ id, at, source, reason, version }]`. */
export function listMemoryHistory(name: string): MemoryHistoryEntry[] {
	loadMemory(name);
	return historyIds(name)
		.reverse()
		.map((id) => readSidecar(name, id))
		.filter((entry): entry is MemoryHistoryEntry => entry !== null);
}

/** One history entry with the content it saved. */
export function readMemoryHistory(name: string, id: string): MemoryHistoryEntry & { content: string; bytes: number } {
	loadMemory(name);
	if (!HISTORY_ID_RE.test(id)) throw new MemoryError(400, "invalid_history_id", "That is not a history entry id.");
	const entry = readSidecar(name, id);
	const file = entry ? readPlainFile(path.join(historyDir(name), `${id}.md`)) : null;
	if (!entry || !file) throw new MemoryError(404, "unknown_history_entry", `There is no history entry \`${id}\` for \`${name}\`.`);
	return { ...entry, content: file.content, bytes: byteLength(file.content) };
}

// --- writing -------------------------------------------------------------

/** Snapshot the current text, then write `next` atomically. Validation is the caller's. */
function commit(name: string, current: string, next: string, source: MemoryHistorySource, reason: string): MemoryWriteResult {
	const entry = snapshot(name, current, source, reason);
	writeAtomic(memoryFile(name), next);
	return { ...readShape(name, next), historyId: entry.id };
}

export interface PatchMemoryInput {
	baseVersion?: unknown;
	reason?: unknown;
	source?: unknown;
	operatorApproved?: unknown;
	ops?: unknown;
}

/** Section operations (PATCH). All apply or none. */
export function patchMemory(name: string, input: PatchMemoryInput): MemoryWriteResult {
	const { content } = loadMemory(name);
	const source = input.source;
	if (typeof source !== "string" || !(MEMORY_WRITE_SOURCES as readonly string[]).includes(source)) {
		throw new MemoryError(400, "invalid_source", `\`source\` must be one of ${MEMORY_WRITE_SOURCES.join(", ")}.`);
	}
	if (SKILL_SOURCES.includes(source) && input.operatorApproved !== true) {
		throw new MemoryError(
			400,
			"operator_approval_required",
			`A write from ${source} needs \`operatorApproved: true\`: propose the exact line to the operator, check it against what is already written, and write only after they say yes.`,
		);
	}
	const reason = readReason(input.reason);
	const baseVersion = readBaseVersion(input.baseVersion);
	checkBaseVersion(baseVersion, memoryVersion(content));
	const next = applyMemoryOps(content, input.ops);
	checkMemoryContent(next);
	return commit(name, content, next, source as MemoryWriteSource, reason);
}

export interface PutMemoryInput {
	baseVersion?: unknown;
	content?: unknown;
	reason?: unknown;
}

/** Whole-file save from Catalog → Memory (PUT). The source is always `ui`. */
export function putMemory(name: string, input: PutMemoryInput): MemoryWriteResult {
	const { content } = loadMemory(name);
	if (typeof input.content !== "string") throw new MemoryError(400, "content_required", "`content` is required: the whole memory text.");
	const reason = readReason(input.reason);
	const baseVersion = readBaseVersion(input.baseVersion);
	checkBaseVersion(baseVersion, memoryVersion(content));
	const next = normalizeContent(input.content);
	checkMemoryContent(next);
	return commit(name, content, next, "ui", reason);
}

/** Bring a history entry back. The restore is itself a write with its own history entry. */
export function restoreMemory(name: string, id: string, input: { baseVersion?: unknown; reason?: unknown }): MemoryWriteResult {
	const entry = readMemoryHistory(name, id);
	const { content } = loadMemory(name);
	const reason = readReason(input.reason);
	const baseVersion = readBaseVersion(input.baseVersion);
	checkBaseVersion(baseVersion, memoryVersion(content));
	const next = normalizeContent(entry.content);
	checkMemoryContent(next);
	return commit(name, content, next, "restore", reason);
}

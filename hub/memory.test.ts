/**
 * The memory store (hub/memory.ts): ensure, read and sections, section
 * operations, refusals, size cap, history and restore, names.
 *
 * Runs against a throwaway TARGET_HOME under the OS temp dir, set before any
 * hub module is imported, so nothing here can touch the real ~/.target.
 */
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-memory-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const memory = await import("./memory.ts");
const { repoRoot } = await import("./repo-paths.ts");
const {
	applyMemoryOps,
	ensureMemory,
	FIXED_HEADINGS,
	listMemoryFiles,
	listMemoryHistory,
	MemoryError,
	memoryDir,
	memorySections,
	patchMemory,
	putMemory,
	readMemory,
	readMemoryHistory,
	restoreMemory,
} = memory;

test.after(() => {
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const SEED = fs.readFileSync(path.join(repoRoot(), "memory", "workflows.md"), "utf8");

function sha16(text: string): string {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}
const SEED_VERSION = sha16(SEED);

/** A fresh memory folder holding only the seed. */
function resetMemory(): void {
	fs.rmSync(memoryDir(), { recursive: true, force: true });
	ensureMemory();
}

function current(): { version: string; content: string } {
	const read = readMemory("workflows");
	return { version: read.version, content: read.content };
}

/** Assert that `fn` throws a MemoryError with this status (and code), and return it. */
function refused(fn: () => unknown, status: number, code?: string): InstanceType<typeof MemoryError> {
	try {
		fn();
	} catch (err) {
		assert.ok(err instanceof MemoryError, `expected a MemoryError, got ${String(err)}`);
		assert.equal(err.status, status, err.message);
		if (code) assert.equal(err.code, code, err.message);
		return err;
	}
	assert.fail(`expected a ${status} refusal`);
}

const APPROVED = { source: "build-workflow", operatorApproved: true } as const;

function patch(ops: unknown[], extra: Record<string, unknown> = {}) {
	return patchMemory("workflows", { ...APPROVED, reason: "test", baseVersion: current().version, ops, ...extra });
}

function sectionText(heading: string): string {
	const section = memorySections(readMemory("workflows").content).find((s) => s.heading === heading);
	assert.ok(section, `section ${heading} exists`);
	return section.text;
}

test("the test home is a temp dir, never the real ~/.target", () => {
	assert.ok(memoryDir().startsWith(tmpHome), memoryDir());
	assert.ok(!memoryDir().startsWith(path.join(os.homedir(), ".target")));
});

test("ensureMemory creates the folder (0700) and workflows.md from the seed, and never overwrites it", () => {
	fs.rmSync(memoryDir(), { recursive: true, force: true });
	const first = ensureMemory();
	assert.deepEqual(first.created, ["workflows"]);
	assert.equal(first.dir, memoryDir());
	assert.equal(fs.readFileSync(path.join(memoryDir(), "workflows.md"), "utf8"), SEED);
	if (process.platform !== "win32") {
		assert.equal(fs.statSync(memoryDir()).mode & 0o777, 0o700);
		assert.equal(fs.statSync(path.join(memoryDir(), "workflows.md")).mode & 0o077, 0, "the file is private too");
	}

	const edited = `${SEED}\nAn operator edit.\n`;
	fs.writeFileSync(path.join(memoryDir(), "workflows.md"), edited);
	const second = ensureMemory();
	assert.deepEqual(second.created, []);
	assert.equal(fs.readFileSync(path.join(memoryDir(), "workflows.md"), "utf8"), edited, "an existing file is kept as it is");
	resetMemory();
});

test("ensureMemory runs at hub boot before the server is created, in the install post step next to sync-skills, and the desktop builds ship the seed", () => {
	const daemon = fs.readFileSync(path.join(repoRoot(), "hub", "daemon.ts"), "utf8");
	const atBoot = daemon.indexOf("ensureMemory()");
	assert.ok(atBoot > 0, "daemon.ts calls ensureMemory()");
	assert.ok(daemon.indexOf("createServer(cfg, log)") > atBoot, "before the server takes requests");

	const install = fs.readFileSync(path.join(repoRoot(), "scripts", "install.ts"), "utf8");
	const syncSkills = install.indexOf('"sync-skills"');
	const atInstall = install.indexOf("ensureMemory()");
	assert.ok(syncSkills > 0 && atInstall > syncSkills, "install.ts calls ensureMemory() in the post step, after sync-skills");

	for (const platform of ["linux", "mac", "windows"]) {
		const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot(), "desktop", platform, "package.json"), "utf8"));
		const filters = pkg.build.extraResources.flatMap((entry: { filter?: string[] }) => entry.filter ?? []);
		assert.ok(filters.includes("memory/**/*"), `desktop/${platform} packages memory/`);
	}
});

test("ensureMemory without any seed fails instead of creating an empty memory", () => {
	const emptySeeds = fs.mkdtempSync(path.join(tmpHome, "no-seed-"));
	assert.throws(() => ensureMemory({ seedDir: emptySeeds }), /no memory seed/);
});

test("the seed: six fixed headings in order with an explanation each, the run-command hard rule, nothing about a real project", () => {
	const sections = memorySections(SEED);
	const level2 = sections.filter((s) => s.level === 2);
	assert.deepEqual(
		level2.map((s) => s.heading),
		[...FIXED_HEADINGS],
	);
	for (const section of level2) assert.ok(section.text.trim().length > 0, `${section.heading} has its one-line explanation`);
	const hard = level2[0].text;
	assert.match(hard, /`run-command`/);
	assert.match(hard, /operator's approval/);
	assert.match(hard, /`create_pipeline`/);
	assert.doesNotMatch(SEED, /feria|cotill|lfc|backoffice/i, "the seed is generic");
	assert.doesNotMatch(SEED, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i, "no workflow ids");
	assert.ok(SEED.endsWith("\n") && !SEED.includes("\r"));
});

test("readMemory returns content, a 16-hex version, bytes and the sections; ?section returns only that one", () => {
	resetMemory();
	const read = readMemory("workflows");
	assert.equal(read.name, "workflows");
	assert.equal(read.content, SEED);
	assert.equal(read.version, SEED_VERSION);
	assert.match(read.version, /^[0-9a-f]{16}$/);
	assert.equal(read.bytes, Buffer.byteLength(SEED));
	assert.equal(read.sections.length, 6);
	assert.ok(read.sections.every((s) => s.level === 2));
	assert.equal(read.warning, undefined);

	const one = readMemory("workflows", { section: "Agent settings" });
	assert.equal(one.section, "Agent settings");
	assert.equal(one.sections.length, 1);
	assert.equal(one.sections[0].heading, "Agent settings");
	assert.match(one.content, /^## Agent settings\n\n/);
	assert.doesNotMatch(one.content, /## Hard rules/);
	assert.equal(one.version, SEED_VERSION, "the version is the whole file's");

	const missing = refused(() => readMemory("workflows", { section: "Nope" }), 404, "unknown_section");
	assert.ok(Array.isArray(missing.extra.sections));
});

test("listMemoryFiles lists workflows with bytes, updatedAt and version", () => {
	resetMemory();
	const files = listMemoryFiles();
	assert.equal(files.length, 1);
	assert.equal(files[0].name, "workflows");
	assert.equal(files[0].bytes, Buffer.byteLength(SEED));
	assert.equal(files[0].version, SEED_VERSION);
	assert.ok(!Number.isNaN(Date.parse(files[0].updatedAt)));
});

test("append, replace and remove a line in a section, ending on the seed's version", () => {
	resetMemory();
	const appended = patch([{ action: "append", section: "Agent settings", text: "- QA-rule one (2026-12-13; why: test)" }]);
	assert.notEqual(appended.version, SEED_VERSION);
	assert.match(sectionText("Agent settings"), /\n\n- QA-rule one \(2026-12-13; why: test\)$/);

	const replaced = patch([{ action: "replace", section: "Agent settings", find: "- QA-rule one (2026-12-13; why: test)", text: "- QA-rule two (2026-12-13; why: test)" }]);
	assert.notEqual(replaced.version, appended.version);
	assert.doesNotMatch(sectionText("Agent settings"), /QA-rule one/);
	assert.match(sectionText("Agent settings"), /QA-rule two/);

	const removed = patch([{ action: "remove", section: "Agent settings", find: "- QA-rule two (2026-12-13; why: test)" }]);
	assert.equal(removed.version, SEED_VERSION);
	assert.equal(removed.content, SEED);
});

test("append to a section that already has bullets keeps them in one list, and removing it gives back the seed", () => {
	resetMemory();
	patch([{ action: "append", section: "Hard rules", text: "- QA-hard (2026-12-13; why: test)" }]);
	const lines = sectionText("Hard rules").split("\n");
	assert.equal(lines[lines.length - 1], "- QA-hard (2026-12-13; why: test)");
	assert.match(lines[lines.length - 2], /^- When no template/, "no blank line inside the list");
	const removed = patch([{ action: "remove", section: "Hard rules", find: "- QA-hard (2026-12-13; why: test)" }]);
	assert.equal(removed.version, SEED_VERSION);
});

test("append to a missing Projects subsection creates `### <project>`; removing its last line removes it", () => {
	resetMemory();
	const created = patch([{ action: "append", section: "Projects / QA-project", text: "- QA-project rule (2026-12-13; why: test)" }]);
	assert.match(created.content, /\n## Projects\n\n[^\n]+\n\n### QA-project\n\n- QA-project rule \(2026-12-13; why: test\)\n$/);
	const sub = created.sections.find((s) => s.heading === "Projects / QA-project");
	assert.ok(sub);
	assert.equal(sub.level, 3);
	assert.match(sectionText("Projects"), /### QA-project/, "the level-2 text includes its subsections");

	const second = patch([{ action: "append", section: "Projects / QA-project", text: "- QA-project second (2026-12-13; why: test)" }]);
	assert.equal(second.content.match(/### QA-project/g)?.length, 1, "the existing subsection is reused");
	patch([{ action: "remove", section: "Projects / QA-project", find: "- QA-project second (2026-12-13; why: test)" }]);
	assert.match(readMemory("workflows").content, /### QA-project/, "still has a line");
	const removed = patch([{ action: "remove", section: "Projects / QA-project", find: "- QA-project rule (2026-12-13; why: test)" }]);
	assert.doesNotMatch(removed.content, /QA-project/);
	assert.equal(removed.version, SEED_VERSION);
});

test("subsections are created only under Projects, and replace/remove on a missing one is a 400", () => {
	resetMemory();
	const lessons = refused(() => patch([{ action: "append", section: "Lessons / QA", text: "- x" }]), 400, "unknown_section");
	assert.match(lessons.message, /^op 0 /);
	refused(() => patch([{ action: "remove", section: "Projects / QA-none", find: "- x" }]), 400, "unknown_section");
	refused(() => patch([{ action: "append", section: "No such section", text: "- x" }]), 400, "unknown_section");
	assert.equal(current().version, SEED_VERSION);
});

test("find absent or present twice is a 400 naming the op index, and one bad op means nothing is applied", () => {
	resetMemory();
	const absent = refused(() => patch([{ action: "remove", section: "Lessons", find: "- QA-not-there" }]), 400, "invalid_op");
	assert.equal(absent.extra.op, 0);
	assert.match(absent.message, /^op 0 \(remove in 'Lessons'\): no line equal to/);

	patch([
		{ action: "append", section: "Lessons", text: "- QA-dup" },
		{ action: "append", section: "Lessons", text: "- QA-dup" },
	]);
	const twice = refused(() => patch([{ action: "replace", section: "Lessons", find: "- QA-dup", text: "- QA-other" }]), 400, "invalid_op");
	assert.match(twice.message, /appears 2 times/);

	const before = current();
	const historyBefore = listMemoryHistory("workflows").length;
	const mixed = refused(
		() =>
			patch([
				{ action: "append", section: "Agent settings", text: "- QA-good" },
				{ action: "remove", section: "Agent settings", find: "- QA-missing" },
			]),
		400,
		"invalid_op",
	);
	assert.equal(mixed.extra.op, 1, "the failing op is named");
	assert.equal(current().version, before.version, "the good op was not applied either");
	assert.doesNotMatch(current().content, /QA-good/);
	assert.equal(listMemoryHistory("workflows").length, historyBefore, "a refused write adds no history entry");

	const malformed = refused(() => patch([{ action: "append", section: "Lessons", text: "- ok" }, { action: "drop", section: "Lessons" }]), 400, "invalid_op");
	assert.equal(malformed.extra.op, 1);
	refused(() => patch([{ action: "append", section: "Lessons", text: "two\nlines" }]), 400, "invalid_op");
	refused(() => patch([{ action: "replace", section: "Lessons", find: "- QA-dup" }]), 400, "invalid_op");
	refused(() => patch([]), 400, "invalid_op");
	refused(() => patchMemory("workflows", { ...APPROVED, reason: "test", baseVersion: current().version }), 400, "invalid_op");
});

test("headings: ops cannot remove one, and a whole-file save must keep the six fixed sections once and in order", () => {
	resetMemory();
	const byOp = refused(() => patch([{ action: "remove", section: "Lessons", find: "## Lessons" }]), 400, "fixed_heading");
	assert.equal(byOp.extra.op, 0);
	refused(() => patch([{ action: "replace", section: "Lessons", find: "- x", text: "## Lessons learnt" }]), 400, "fixed_heading");

	const base = { baseVersion: SEED_VERSION, reason: "test" };
	const withoutLessons = SEED.replace("## Lessons\n", "");
	const missing = refused(() => putMemory("workflows", { ...base, content: withoutLessons }), 400, "fixed_heading_missing");
	assert.deepEqual(missing.extra.missing, ["Lessons"]);
	assert.match(missing.message, /## Lessons/);

	const swapped = SEED.replace("## Lessons", "## TMP").replace("## Projects", "## Lessons").replace("## TMP", "## Projects");
	refused(() => putMemory("workflows", { ...base, content: swapped }), 400, "fixed_heading_order");
	refused(() => putMemory("workflows", { ...base, content: `${SEED}\n## Lessons\n\nagain\n` }), 400, "fixed_heading_repeated");
	assert.equal(current().version, SEED_VERSION, "nothing was written");
	assert.equal(listMemoryHistory("workflows").length, 0);

	// A heading inside fenced code is text, not a section.
	const fenced = SEED.replace("## Lessons\n", "```\n## Lessons\n```\n");
	refused(() => putMemory("workflows", { ...base, content: fenced }), 400, "fixed_heading_missing");
});

test("a stale baseVersion is a 409 carrying the current version (PATCH, PUT and restore)", () => {
	resetMemory();
	const changed = patch([{ action: "append", section: "Lessons", text: "- QA-409" }]);
	const stalePatch = refused(
		() => patchMemory("workflows", { ...APPROVED, reason: "test", baseVersion: SEED_VERSION, ops: [{ action: "append", section: "Lessons", text: "- x" }] }),
		409,
		"stale_version",
	);
	assert.equal(stalePatch.extra.version, changed.version);
	const stalePut = refused(() => putMemory("workflows", { baseVersion: SEED_VERSION, content: SEED, reason: "test" }), 409, "stale_version");
	assert.equal(stalePut.extra.version, changed.version);
	const entry = listMemoryHistory("workflows")[0];
	const staleRestore = refused(() => restoreMemory("workflows", entry.id, { baseVersion: SEED_VERSION, reason: "test" }), 409, "stale_version");
	assert.equal(staleRestore.extra.version, changed.version);
	refused(() => patchMemory("workflows", { ...APPROVED, reason: "test", ops: [{ action: "append", section: "Lessons", text: "- x" }] }), 400, "base_version_required");
	assert.equal(current().version, changed.version);
});

test("source rules: a skill source needs operatorApproved true; reason and a known source are required", () => {
	resetMemory();
	const ops = [{ action: "append", section: "Lessons", text: "- QA-source" }];
	for (const source of ["build-workflow", "create-workflow"]) {
		refused(() => patchMemory("workflows", { source, reason: "r", baseVersion: SEED_VERSION, ops }), 400, "operator_approval_required");
		refused(() => patchMemory("workflows", { source, operatorApproved: "true", reason: "r", baseVersion: SEED_VERSION, ops }), 400, "operator_approval_required");
	}
	refused(() => patchMemory("workflows", { source: "codex", operatorApproved: true, reason: "r", baseVersion: SEED_VERSION, ops }), 400, "invalid_source");
	refused(() => patchMemory("workflows", { reason: "r", baseVersion: SEED_VERSION, ops }), 400, "invalid_source");
	refused(() => patchMemory("workflows", { ...APPROVED, baseVersion: SEED_VERSION, ops }), 400, "reason_required");
	refused(() => patchMemory("workflows", { ...APPROVED, reason: "x".repeat(501), baseVersion: SEED_VERSION, ops }), 400, "reason_too_long");
	assert.equal(current().version, SEED_VERSION);

	const ui = patchMemory("workflows", { source: "ui", reason: "from the UI", baseVersion: SEED_VERSION, ops });
	assert.equal(listMemoryHistory("workflows")[0].source, "ui");
	const create = patchMemory("workflows", {
		source: "create-workflow",
		operatorApproved: true,
		reason: "approved",
		baseVersion: ui.version,
		ops: [{ action: "remove", section: "Lessons", find: "- QA-source" }],
	});
	assert.equal(create.version, SEED_VERSION);
	assert.equal(listMemoryHistory("workflows")[0].source, "create-workflow");
});

/** The seed with one filler bullet at the end of Lessons, exactly `bytes` long. */
function seedOfSize(bytes: number): string {
	// "- " + filler + "\n\n" goes in front of "## Projects": 4 bytes plus the filler.
	const filler = bytes - Buffer.byteLength(SEED) - 4;
	assert.ok(filler > 0);
	const text = SEED.replace("## Projects", `- ${"z".repeat(filler)}\n\n## Projects`);
	assert.equal(Buffer.byteLength(text), bytes);
	return text;
}

test("size: above 20 KiB is saved with a warning, above 24 KiB is a 413 and nothing is written", () => {
	resetMemory();
	const big = seedOfSize(21 * 1024);
	const saved = putMemory("workflows", { baseVersion: SEED_VERSION, content: big, reason: "size test" });
	assert.ok(saved.bytes > 20 * 1024 && saved.bytes <= 24 * 1024, String(saved.bytes));
	assert.match(saved.warning ?? "", /20 KiB/);
	assert.match(readMemory("workflows").warning ?? "", /24 KiB/);
	assert.match(readMemory("workflows", { section: "Lessons" }).warning ?? "", /20 KiB/);

	const tooBig = seedOfSize(24 * 1024 + 1);
	const over = refused(() => putMemory("workflows", { baseVersion: saved.version, content: tooBig, reason: "size test" }), 413, "memory_too_large");
	assert.equal(over.extra.limit, 24 * 1024);
	assert.ok((over.extra.bytes as number) > 24 * 1024);
	assert.match(over.message, /Condense/);
	assert.equal(current().version, saved.version);

	// An append that crosses the cap is refused the same way.
	const nearCap = seedOfSize(24 * 1024 - 40);
	const near = putMemory("workflows", { baseVersion: saved.version, content: nearCap, reason: "size test" });
	refused(() => patchMemory("workflows", { ...APPROVED, reason: "r", baseVersion: near.version, ops: [{ action: "append", section: "Lessons", text: `- ${"y".repeat(80)}` }] }), 413);

	const back = putMemory("workflows", { baseVersion: near.version, content: SEED, reason: "back to the seed" });
	assert.equal(back.version, SEED_VERSION);
	assert.equal(back.warning, undefined);
});

test("a whole-file save normalizes line ends and the final newline", () => {
	resetMemory();
	const crlf = SEED.replace(/\n/g, "\r\n").replace(/\r\n$/, "");
	const saved = putMemory("workflows", { baseVersion: SEED_VERSION, content: crlf, reason: "crlf" });
	assert.equal(saved.content, SEED);
	assert.equal(saved.version, SEED_VERSION);
});

test("history: every write saves the text it replaced with at, source, reason and version, newest first", () => {
	resetMemory();
	const first = patch([{ action: "append", section: "Lessons", text: "- QA-h1" }], { reason: "first" });
	const second = putMemory("workflows", { baseVersion: first.version, content: SEED, reason: "second" });
	const entries = listMemoryHistory("workflows");
	assert.equal(entries.length, 2);
	assert.deepEqual(
		entries.map((e) => [e.source, e.reason]),
		[
			["ui", "second"],
			["build-workflow", "first"],
		],
	);
	assert.equal(entries[0].id, second.historyId);
	assert.equal(entries[1].id, first.historyId);
	assert.ok(Date.parse(entries[0].at) > Date.parse(entries[1].at), "times strictly increase");
	assert.equal(entries[1].version, SEED_VERSION, "the first entry holds the seed");
	assert.equal(entries[0].version, first.version);

	const saved = readMemoryHistory("workflows", entries[0].id);
	assert.equal(saved.content, first.content);
	assert.equal(sha16(saved.content), saved.version);
	assert.equal(readMemoryHistory("workflows", entries[1].id).content, SEED);

	const sidecar = JSON.parse(fs.readFileSync(path.join(memoryDir(), ".history", "workflows", `${entries[0].id}.json`), "utf8"));
	assert.deepEqual(Object.keys(sidecar).sort(), ["at", "reason", "source", "version"]);
	assert.ok(fs.existsSync(path.join(memoryDir(), ".history", "workflows", `${entries[0].id}.md`)));
	assert.match(entries[0].id, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-ui$/);
	refused(() => readMemoryHistory("workflows", "2026-01-01T00-00-00.000Z-ui"), 404, "unknown_history_entry");
});

test("history keeps the last 100 entries", () => {
	resetMemory();
	let version = SEED_VERSION;
	for (let i = 0; i < 105; i++) {
		const ops = i % 2 === 0 ? [{ action: "append", section: "Lessons", text: "- QA-prune" }] : [{ action: "remove", section: "Lessons", find: "- QA-prune" }];
		version = patchMemory("workflows", { ...APPROVED, reason: `write ${i}`, baseVersion: version, ops }).version;
	}
	const entries = listMemoryHistory("workflows");
	assert.equal(entries.length, 100);
	assert.equal(entries[0].reason, "write 104");
	assert.equal(entries[99].reason, "write 5", "the five oldest were pruned");
	assert.equal(fs.readdirSync(path.join(memoryDir(), ".history", "workflows")).length, 200, "one .md and one .json per entry");
});

test("restore brings an entry back, needs the current baseVersion and adds its own entry", () => {
	resetMemory();
	const changed = patch([{ action: "append", section: "Lessons", text: "- QA-restore" }], { reason: "add" });
	const seedEntry = listMemoryHistory("workflows")[0];
	assert.equal(seedEntry.version, SEED_VERSION);

	refused(() => restoreMemory("workflows", seedEntry.id, { baseVersion: changed.version }), 400, "reason_required");
	const restored = restoreMemory("workflows", seedEntry.id, { baseVersion: changed.version, reason: "undo the test line" });
	assert.equal(restored.version, SEED_VERSION);
	assert.equal(readMemory("workflows").content, SEED);

	const entries = listMemoryHistory("workflows");
	assert.equal(entries.length, 2);
	assert.equal(entries[0].id, restored.historyId);
	assert.equal(entries[0].source, "restore");
	assert.equal(entries[0].reason, "undo the test line");
	assert.equal(entries[0].version, changed.version, "the restore saved the text it replaced");
	refused(() => restoreMemory("workflows", "2026-01-01T00-00-00.000Z-ui", { baseVersion: SEED_VERSION, reason: "r" }), 404, "unknown_history_entry");
});

test("bad names and traversal are refused with 400; a valid absent name is 404; links are not followed", () => {
	resetMemory();
	for (const name of ["..", "../config", "..%2Fconfig", "Workflows", "a".repeat(41), "", "work flows", "workflows.md", "config.json"]) {
		refused(() => readMemory(name), 400, "invalid_name");
		refused(() => putMemory(name, { baseVersion: SEED_VERSION, content: SEED, reason: "r" }), 400, "invalid_name");
		refused(() => listMemoryHistory(name), 400, "invalid_name");
	}
	assert.ok(memory.isValidMemoryName("a".repeat(40)));
	refused(() => readMemory("qa-missing"), 404, "unknown_memory");
	refused(() => patchMemory("qa-missing", { ...APPROVED, reason: "r", baseVersion: SEED_VERSION, ops: [] }), 404, "unknown_memory");
	refused(() => listMemoryHistory("qa-missing"), 404, "unknown_memory");
	for (const id of ["..", "../../config", "..%2F..%2Fconfig", "x.json"]) {
		refused(() => readMemoryHistory("workflows", id), 400, "invalid_history_id");
		refused(() => restoreMemory("workflows", id, { baseVersion: SEED_VERSION, reason: "r" }), 400, "invalid_history_id");
	}

	if (process.platform !== "win32") {
		const outside = path.join(tmpHome, "outside.md");
		fs.writeFileSync(outside, SEED);
		fs.symlinkSync(outside, path.join(memoryDir(), "linked.md"));
		refused(() => readMemory("linked"), 400, "not_a_regular_file");
		assert.deepEqual(
			listMemoryFiles().map((f) => f.name),
			["workflows"],
			"a link is not listed",
		);

		fs.rmSync(memoryDir(), { recursive: true, force: true });
		const elsewhere = fs.mkdtempSync(path.join(tmpHome, "elsewhere-"));
		fs.writeFileSync(path.join(elsewhere, "workflows.md"), SEED);
		fs.symlinkSync(elsewhere, memoryDir());
		refused(() => readMemory("workflows"), 500, "unsafe_memory_dir");
		fs.rmSync(memoryDir(), { force: true });
	}
	resetMemory();
});

test("writes are atomic: no temp file is left in the memory folder", () => {
	resetMemory();
	const a = patch([{ action: "append", section: "Lessons", text: "- QA-atomic" }]);
	putMemory("workflows", { baseVersion: a.version, content: SEED, reason: "r" });
	const leftovers = [
		...fs.readdirSync(memoryDir()),
		...fs.readdirSync(path.join(memoryDir(), ".history", "workflows")),
	].filter((name) => name.endsWith(".tmp"));
	assert.deepEqual(leftovers, []);
});

test("applyMemoryOps is pure: it returns the new text and leaves the file alone", () => {
	resetMemory();
	const next = applyMemoryOps(SEED, [{ action: "append", section: "Agent settings", text: "- QA-pure" }]);
	assert.match(next, /- QA-pure/);
	assert.equal(current().content, SEED);
	assert.equal(applyMemoryOps(next, [{ action: "remove", section: "Agent settings", find: "- QA-pure" }]), SEED);
});

test("a code fence can neither be added nor removed by a section operation (it would hide the headings after it)", () => {
	resetMemory();
	patch([{ action: "append", section: "Projects / QA-b", text: "- QA-b rule" }]);
	const before = current().version;
	for (const text of ["```", "~~~", "  ```js", "````"]) {
		const refusedAppend = refused(() => patch([{ action: "append", section: "Projects / QA-a", text }]), 400, "invalid_op");
		assert.equal(refusedAppend.extra.op, 0);
		assert.match(refusedAppend.message, /code fence/);
	}
	refused(() => patch([{ action: "replace", section: "Lessons", find: "```", text: "- x" }]), 400, "invalid_op");
	refused(() => patch([{ action: "remove", section: "Lessons", find: "~~~" }]), 400, "invalid_op");
	assert.equal(current().version, before, "nothing was written");
	assert.ok(readMemory("workflows").sections.some((s) => s.heading === "Projects / QA-b"), "the subsection is still visible");
	resetMemory();
});

test("the history folder is never followed through a link, and ensureMemory never chmods a linked folder's target", () => {
	if (process.platform === "win32") return;
	resetMemory();
	const outside = fs.mkdtempSync(path.join(tmpHome, "outside-history-"));
	fs.chmodSync(outside, 0o755);
	fs.rmSync(path.join(memoryDir(), ".history"), { recursive: true, force: true });
	fs.symlinkSync(outside, path.join(memoryDir(), ".history"));
	refused(() => putMemory("workflows", { baseVersion: SEED_VERSION, content: SEED, reason: "r" }), 500, "unsafe_memory_dir");
	refused(() => listMemoryHistory("workflows"), 500, "unsafe_memory_dir");
	assert.deepEqual(fs.readdirSync(outside), [], "nothing was written through the link");
	assert.equal(fs.statSync(outside).mode & 0o777, 0o755, "the link's target keeps its mode");
	assert.equal(current().version, SEED_VERSION, "the refused write changed nothing");

	// One level down: .history/workflows as a link.
	fs.rmSync(path.join(memoryDir(), ".history"), { force: true });
	fs.mkdirSync(path.join(memoryDir(), ".history"));
	fs.symlinkSync(outside, path.join(memoryDir(), ".history", "workflows"));
	refused(() => putMemory("workflows", { baseVersion: SEED_VERSION, content: SEED, reason: "r" }), 500, "unsafe_memory_dir");
	assert.deepEqual(fs.readdirSync(outside), []);

	// The memory folder itself as a link: refused before the chmod.
	fs.rmSync(memoryDir(), { recursive: true, force: true });
	fs.symlinkSync(outside, memoryDir());
	assert.throws(() => ensureMemory(), /not a plain directory/);
	assert.equal(fs.statSync(outside).mode & 0o777, 0o755, "ensureMemory did not chmod the link's target");
	fs.rmSync(memoryDir(), { force: true });
	resetMemory();
});

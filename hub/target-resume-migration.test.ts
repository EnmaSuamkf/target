/**
 * A database written before Resume Target existed (target-resume.ts): its `targets` table
 * has the Target pause's `paused_at` and no `resumed_at`, and a Target is paused with a held
 * operation. It opens without a manual step, the paused Target is still paused, and the resume
 * works on it, as it does on a new database.
 *
 * Same convention as report-announce-digest-migration.test.ts: the legacy tables are seeded
 * before db.ts is imported, so every assertion runs against the real upgrade path. A
 * throwaway TARGET_HOME, so nothing here touches the operator's real ~/.target.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-resume-migration-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const legacyDbFile = path.join(tmpHome, "target.db");
{
	fs.mkdirSync(path.dirname(legacyDbFile), { recursive: true });
	const legacy = new DatabaseSync(legacyDbFile);
	legacy.exec(`
		CREATE TABLE targets (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			goal TEXT NOT NULL DEFAULT '',
			done_criteria TEXT NOT NULL DEFAULT '',
			instructions TEXT NOT NULL DEFAULT '',
			workdirs TEXT NOT NULL DEFAULT '[]',
			release_tag_pattern TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'draft',
			planner_workflow_id TEXT NULL,
			planner_paused INTEGER NOT NULL DEFAULT 0,
			created_at TEXT,
			updated_at TEXT,
			archived_at TEXT NULL,
			reported_digest TEXT NULL,
			paused_at TEXT NULL
		);
		CREATE TABLE target_held (
			id TEXT PRIMARY KEY,
			target_id TEXT NOT NULL,
			workflow_id TEXT NOT NULL,
			step_id TEXT NULL,
			step_key TEXT NOT NULL,
			kind TEXT NOT NULL,
			replay TEXT NOT NULL DEFAULT 'null',
			held_at TEXT NOT NULL,
			UNIQUE (workflow_id, step_key)
		);
	`);
	const now = new Date().toISOString();
	legacy
		.prepare(
			"INSERT INTO targets (id, name, status, created_at, updated_at, paused_at) VALUES ('legacy-target', 'a Target paused by the version before', 'active', ?, ?, ?)",
		)
		.run(now, now, now);
	legacy
		.prepare(
			"INSERT INTO target_held (id, target_id, workflow_id, step_id, step_key, kind, replay, held_at) VALUES ('legacy-held', 'legacy-target', 'legacy-wf', NULL, '', 'exec', 'null', ?)",
		)
		.run(now);
	legacy.close();
}

const { ensureTargetsSchema, dropHeldOperation, getTarget, pauseHoldOf, updateTarget, TargetStoreError } = await import(
	"./targets-store.ts"
);
const { pauseOf } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");
const { open } = await import("./db.ts");

test("a database from before the resume opens, and its paused Target is still paused", () => {
	ensureTargetsSchema();
	const columns = (open().prepare("PRAGMA table_info(targets)").all() as { name: string }[]).map((c) => c.name);
	assert.ok(columns.includes("paused_at"), "the pause column is kept");
	assert.ok(columns.includes("resumed_at"), "the resume column is added in place");

	const target = getTarget("legacy-target");
	assert.ok(target, "the Target is readable");
	assert.equal(target.resumedAt, null, "a Target paused before has no resume");
	assert.equal(pauseHoldOf(target), "paused");
	const pause = pauseOf(target);
	assert.equal(pause?.state, "paused", "its pause shows as it did");
	assert.equal(pause?.held.length, 1, "its held operation is still held");
});

test("the resume of that Target works: it resumes, refuses changes while its held work is released, and settles when that work is gone", () => {
	assert.equal(resumeTarget("legacy-target").resumed, true);
	assert.equal(resumeTarget("legacy-target").resumed, false, "a second one changes nothing");

	const resuming = getTarget("legacy-target")!;
	assert.equal(pauseHoldOf(resuming), "resuming");
	assert.equal(pauseOf(resuming)?.state, "resuming");
	assert.equal(pauseOf(resuming)?.held[0].stepNumber, null, "its held turn has no step");
	// P8: the archive waits for the release; the status can change while the Target resumes (review finding 12).
	assert.throws(
		() => updateTarget("legacy-target", { archived: true }),
		(err: unknown) => err instanceof TargetStoreError && err.code === "target_resuming",
	);
	assert.equal(updateTarget("legacy-target", { status: "abandoned" }).status, "abandoned", "the status changes while it resumes");
	assert.equal(updateTarget("legacy-target", { goal: "after the upgrade" }).goal, "after the upgrade", "its goal still edits");

	assert.equal(dropHeldOperation("legacy-held"), true);
	const settled = getTarget("legacy-target")!;
	assert.equal(settled.pausedAt, null);
	assert.equal(settled.resumedAt, null);
	assert.equal(pauseOf(settled), null);
	assert.equal(updateTarget("legacy-target", { status: "active" }).status, "active", "and its status can change again");
});

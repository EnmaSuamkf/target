/**
 * The byte-for-byte check of contract B3: a workflow whose agent never changed sends the same prompts as before the
 * handoff existed. The prompts are those of fixtures/no-change-scenario.ts, recorded from the committed code (HEAD
 * before the handoff) into fixtures/golden/no-change-prompts.json, and compared here, string for string.
 *
 * To record the golden again, run the same scenario on the commit that is to be the reference and write its output
 * there; this test then guards every later change to what a prompt is made of.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-handoff-golden-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });

const { runNoChangeScenario } = await import("./fixtures/no-change-scenario.ts");

const GOLDEN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "golden", "no-change-prompts.json");

test.after(() => {
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("the prompts of a workflow whose agent never changed are byte for byte those recorded before the handoff", async () => {
	const got = await runNoChangeScenario();
	const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as typeof got;
	assert.equal(got.status, "completed");
	assert.equal(got.prompts.length, golden.prompts.length, "the same number of dispatches");
	assert.equal(JSON.stringify(got), JSON.stringify(golden), "the same bytes, in the same order, to the same hooks");
});

test("no prompt of that workflow carries a handoff", async () => {
	const got = await runNoChangeScenario();
	for (const prompt of got.prompts) {
		assert.ok(!(prompt.input ?? "").includes("Another agent"));
		assert.ok(!(prompt.input ?? "").includes("The steps of this workflow that have finished"));
	}
});

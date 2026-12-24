/**
 * The create-workflow skill and the docs must describe the model feature, and
 * must not claim the hub never passes `--model`.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const root = path.join(import.meta.dirname, "..");
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");

test("the create-workflow skill asks for the model right after the agent, from list_runners models[]", () => {
	const skill = read("skills/create-workflow/SKILL.md");
	assert.match(skill, /models\[\]/);
	assert.match(skill, /CLI default/);
	assert.match(skill, /1\. Which agent[^\n]*\n2\. Which model\?/);
	assert.match(skill, /Never invent or guess a model id/);
});

test("README and docs/runners.md describe the allowlist, the picker, CLI default and editing after create", () => {
	for (const file of ["README.md", "docs/runners.md"]) {
		const text = read(file);
		assert.match(text, /Agent models/, file);
		assert.match(text, /CLI default/, file);
		assert.match(text, /\/model/, `${file} should mention PATCH /api/workflows/:id/model`);
		assert.doesNotMatch(text, /hub passes no `--model`/, file);
	}
});

test("README, the four docs and the changelog describe the effort: the levels per agent and what CLI default means", () => {
	const files = ["README.md", "docs/runners.md", "docs/standalone-steps.md", "docs/failure-recovery.md", "docs/targets.md", "CHANGELOG.md"];
	for (const file of files) {
		const text = read(file).replace(/\s+/g, " ");
		assert.match(text, /effort/i, `${file} describes the effort`);
		assert.match(text, /`low`, `medium`, `high`, `xhigh`, `max`/, `${file} names the levels of claude and codex`);
		assert.match(text, /`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`/, `${file} names copilot's levels`);
		assert.match(text, /inside the model id/, `${file} says why Cursor and free-code have none`);
		assert.match(text, /configured (?:with|to)/, `${file} says what CLI default means`);
	}
	const runners = read("docs/runners.md");
	assert.match(runners, /\| `claude` \| `low`, `medium`, `high`, `xhigh`, `max` \| `--effort <level>` \|/, "runners.md: the flag per agent");
	assert.match(runners, /`-c model_reasoning_effort="<level>"`/);
	assert.match(runners, /`--reasoning-effort <level>`/);
	assert.match(read("CHANGELOG.md").split("## [Unreleased]")[1]!.split(/\n## \[/)[0]!, /Reasoning effort per workflow/, "the entry is under Unreleased");
});

test("acceptBypassRisk: a planner sends it only under the memory's standing yes, and every skill says the same", () => {
	const flat = (file: string): string => read(file).replace(/\s+/g, " ");
	for (const name of ["build-workflow", "create-workflow", "target", "target-workflows"]) {
		const text = flat(`skills/${name}/SKILL.md`);
		assert.match(text, /standing yes/, `${name} names it`);
		assert.match(text, /planners may use `?bypassPermissions`? and accept its risk/, `${name}: which line counts`);
		assert.doesNotMatch(text, /Never send acceptBypassRisk\.|\*\*Never `acceptBypassRisk`/, `${name}: no leftover of the old rule`);
	}
	const build = flat("skills/build-workflow/SKILL.md");
	assert.match(build, /\*\*Without the line\*\*: never send the flag/);
	assert.match(build, /The Target's instructions win when they are stricter/);
	assert.match(build, /never sandbox `host` in a docker workflow, never `run-command`/);
	assert.match(flat("skills/target/SKILL.md"), /Without that line, never send it\./, "the planner's own context keeps the default");
	assert.match(flat("docs/targets.md"), /can run any command on the machine without asking/);
});

/**
 * C17 of the Target controls M3 QA: a real run with the real `claude` CLI, on its own stack (pair L, whose
 * PATH has no fake agent). A Target with a planner and a linked workflow of two short steps, model
 * claude-haiku-5-5, permission mode acceptEdits. The first step says a word to remember; the hub is paused
 * while it runs, the Target is resumed, and the second step, which asks for the word, runs once and answers
 * it in the same conversation (the same session). Plain Node.
 */
import * as os from "node:os";
import * as path from "node:path";
import { addStep, check, linkWf, milestoneOf, planner, S, short, startWf, targetOf, until, waitDone, workflow } from "../../target-controls-m2/lib/framework.mjs";
import { pauseOk, resumeOk, stepOf, wait } from "./common.mjs";
import { PRELUDE } from "../../target-controls-m1/lib/browser.mjs";

/** The real claude's own configuration folder: its session files stay there (the rules allow it for C17). */
export const REAL_CLAUDE_CONFIG = path.join(os.homedir(), ".claude");

export async function c17(c, pair) {
	const p = await planner(c, pair, "c17 planner", []);
	const t = await targetOf(c, pair, "C17 target", { status: "active", planner: p.id });
	const m = await milestoneOf(pair, t, "C17 milestone");
	const w = await workflow(c, pair, "c17 conversation", { body: { permissionMode: "acceptEdits" } });
	await linkWf(pair, w.id, m);
	const allow = await pair.api("PUT", "/api/settings/models", { runners: { claude: { custom: ["claude-haiku-5-5"] } } });
	check(allow.status === 200, `add the model to the allowlist: ${allow.status} ${short(allow.json)}`);
	const model = await pair.api("PATCH", `/api/workflows/${w.id}/model`, { model: "claude-haiku-5-5" });
	check(model.status === 200, `set the model: ${model.status} ${short(model.json)}`);
	const s1 = await addStep(pair, w.id, "Remember this word for later: ORCHID. Call no tool. Answer in one line.");
	const s2 = await addStep(pair, w.id, "What is the word you were asked to remember? Call no tool. Answer in one line, with the word.");
	check((await startWf(pair, w.id, [s1, s2])).status === 200, "start the two steps");
	await until("the first step runs", async () => (await stepOf(pair, w.id, s1)).status === "running", 180_000);
	await pauseOk(pair, t, "pause while the first step runs");
	await until("the first step finishes during the pause", async () => (await stepOf(pair, w.id, s1)).status === "done", 300_000);
	await wait(1000);
	await resumeOk(pair, t, "resume");
	await waitDone(pair, w.id, [s2], "the second step", 300_000);
	const first = await stepOf(pair, w.id, s1);
	const second = await stepOf(pair, w.id, s2);
	check(/orchid/i.test(String(second.result ?? "")), `the second step answers the word: ${short(second.result)}`);
	check(first.sessionId && second.sessionId, `both steps have a session: ${short([first.sessionId, second.sessionId])}`);
	check(first.sessionId === second.sessionId, `the conversation is the same: ${short([first.sessionId, second.sessionId])}`);
	check(second.retryCount === 0 && second.status === "done", `the second step ran once and is done: ${second.status}, retries ${second.retryCount}`);
	c.details.sessionSame = first.sessionId === second.sessionId;
	c.details.answer = String(second.result ?? "").slice(0, 80);
	c.details.paused = true;
	// The Target's page of this stack, at 1440 px, kept as the case's screenshot (the one browser window: this case runs
	// after the other browser cases of the same chain).
	const b = S.browser;
	b.viewport(1440, 900);
	b.go(`${pair.hub}/`);
	const signedIn = b.page(`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ARGS.pw }) }); return r.status;`, { pw: pair.password }, PRELUDE);
	check(signedIn === 200, `the browser could not sign in to the hub (${signedIn})`);
	b.go(`${pair.hub}/`);
	check(b.page(`return await openTargets();`, {}, PRELUDE), "the Targets tab did not open");
	check(b.page(`return await pickTarget(ARGS.id);`, { id: t }, PRELUDE), "the Target is on the page");
	const file = path.join(S.shots, "C17-target-1440x900.jpg");
	b.screenshot(file);
	c.details.screenshot = path.basename(file);
}

/**
 * The landing page's texts (hub/ui/src/views/LandingView.tsx): what anyone who
 * opens the hub reads before signing in has to be true for a hub that is not
 * linked to a server. This reads the source, like the other ui-*.test.ts files,
 * and needs no DOM:
 *
 *  1. **The false sentences stay gone.** No "no account, telemetry or remote
 *     server", no "no cloud", and every claim that data stays on the machine
 *     carries its full condition ("unless you link a server, turn on activity
 *     reporting or use Slack notifications") in the same sentence: those are
 *     the three ways data leaves an unlinked hub.
 *  2. **The linked case is said**: what a linked server receives.
 *  3. **The five agents** are named.
 *  4. **The open source line** sits with links to the repository and to
 *     CONTRIBUTING.md, each opening in a new tab with rel="noopener".
 *  5. **The way in is unchanged**: the Sign in and set-up buttons keep their
 *     handlers, one per place they were on the page.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const source = fs.readFileSync(fileURLToPath(new URL("./ui/src/views/LandingView.tsx", import.meta.url)), "utf8");

const count = (pattern: RegExp): number => (source.match(pattern) ?? []).length;

/** Sentences that were false on the landing and must not come back. */
const FALSE_SENTENCES = [/no account/i, /no telemetry/i, /no remote server/i, /no cloud/i, /staying on your machine/i];

test("no false claim about accounts, telemetry, the server or the cloud", () => {
	for (const pattern of FALSE_SENTENCES) {
		assert.doesNotMatch(source, pattern, `a false sentence is back: ${pattern}`);
	}
});

test("every claim that data stays on the machine says its condition in the same sentence", () => {
	const claim = /nothing leaves|everything stays|stays on this machine|stays here/gi;
	let found = 0;
	for (const match of source.matchAll(claim)) {
		found++;
		const rest = source.slice(match.index ?? 0);
		// JSX wraps long text across lines; the page renders those breaks as single spaces.
		const sentence = rest.slice(0, rest.indexOf(".")).replace(/\s+/g, " ");
		assert.match(
			sentence,
			/unless you link a server, turn on activity reporting or use Slack notifications/,
			`claim without its full condition: "${sentence.slice(0, 80)}"`,
		);
	}
	assert.ok(found >= 1, "the landing should still say where the hub's data stays, with its condition");
});

test("the linked case is said: what a linked server receives", () => {
	assert.match(
		source,
		/If you link a server, workflow activity, token usage and the full text of conversations go to it, and that server can be your own\./,
	);
});

test("the five agents are named", () => {
	for (const agent of ["Claude Code", "free-code", "Cursor Agent", "GitHub Copilot", "OpenAI Codex"]) {
		assert.ok(source.includes(agent), `${agent} is not named on the landing`);
	}
});

test("the open source line links the repository and CONTRIBUTING.md, each in a new tab with rel=\"noopener\"", () => {
	const footer = source.slice(source.indexOf("<footer"), source.indexOf("</footer>"));
	assert.match(footer, /open source under the MIT License/);
	const anchors = [...footer.matchAll(/<a\s[^>]*>/g)].map((match) => match[0]);
	for (const url of [
		"https://github.com/EnmaSuamkf/target",
		"https://github.com/EnmaSuamkf/target/blob/main/CONTRIBUTING.md",
	]) {
		const anchor = anchors.find((tag) => tag.includes(`href="${url}"`));
		assert.ok(anchor, `no link to ${url} in the footer`);
		assert.ok(anchor.includes('target="_blank"'), `the link to ${url} does not open a new tab`);
		assert.ok(anchor.includes('rel="noopener"'), `the link to ${url} lacks rel="noopener"`);
	}
});

test("the way in is unchanged: Sign in and set-up keep their handlers in the same places", () => {
	assert.equal(count(/onClick=\{onSignIn\}/g), 3, "Sign in: nav, hero and closing section");
	assert.equal(count(/onClick=\{onGetStarted\}/g), 3, "Get started / set up: nav, hero and closing section");
	assert.match(source, /Set up this machine →/);
});

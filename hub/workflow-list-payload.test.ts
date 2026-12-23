/**
 * What `GET /api/workflows` leaves out: the conversation context text, which was
 * over 90% of a listing the UI polls every 2s (5 MB with 217 workflows). The row
 * says whether there is one (`hasConversationContext`) and the text is in
 * `GET /api/workflows/:id`, as in every other route that answers a workflow.
 *
 * Hits the real hub server on an ephemeral port, with a throwaway TARGET_HOME.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-list-payload-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");

const { insertWorkflow, open } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;
test.after(() => {
	server.close();
});

const TEXT = "The background every step of this workflow inherits.";

function seed(id: string, conversationContext: string | null): void {
	insertWorkflow({
		id,
		name: id,
		agentName: `agent-${id}`,
		hookUrl: "http://127.0.0.1:1/hook",
		secret: "s",
		mdPath: path.join(tmpHome, `${id}.md`),
		conversationContext,
	});
}

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; text: string }> {
	const res = await fetch(`${baseUrl}${route}`, {
		method,
		headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, text: await res.text() };
}

type Row = Record<string, unknown> & { id: string };
const rowsOf = (text: string): Map<string, Row> =>
	new Map((JSON.parse(text) as { workflows: Row[] }).workflows.map((w) => [w.id, w]));

seed("with", TEXT);
seed("without", null);
seed("filed", TEXT);
open().prepare("UPDATE workflows SET archived_at = ? WHERE id = 'filed'").run(new Date().toISOString());

test("the listing says whether there is a context and never carries its text, under any archived filter", async () => {
	for (const query of ["", "?archived=include", "?archived=only"]) {
		const { status, text } = await call("GET", `/api/workflows${query}`);
		assert.equal(status, 200);
		assert.ok(!text.includes(TEXT), query);
		for (const row of rowsOf(text).values()) {
			// Absent, not null: null is how a workflow without a context reads.
			assert.ok(!("conversationContext" in row), `${row.id} ${query}`);
			assert.equal(row.hasConversationContext, row.id !== "without", `${row.id} ${query}`);
		}
	}
	const all = rowsOf((await call("GET", "/api/workflows?archived=include")).text);
	assert.deepEqual([...all.keys()].sort(), ["filed", "with", "without"]);
});

test("the text is the only thing the listing drops from a workflow", async () => {
	const listed = rowsOf((await call("GET", "/api/workflows")).text).get("with")!;
	const detail = (JSON.parse((await call("GET", "/api/workflows/with")).text) as { workflow: Row }).workflow;
	const { conversationContext, ...rest } = detail;
	assert.equal(conversationContext, TEXT);
	assert.deepEqual(listed, rest);
});

test("saving and clearing the context answers with the text and moves the listing's flag", async () => {
	const saved = await call("PATCH", "/api/workflows/without/context", { conversationContext: "new background" });
	assert.equal(saved.status, 200);
	const { workflow } = JSON.parse(saved.text) as { workflow: Row };
	assert.equal(workflow.conversationContext, "new background");
	assert.equal(workflow.hasConversationContext, true);
	assert.equal(rowsOf((await call("GET", "/api/workflows")).text).get("without")!.hasConversationContext, true);

	const cleared = await call("PATCH", "/api/workflows/without/context", { conversationContext: "" });
	assert.equal(cleared.status, 200);
	assert.equal(rowsOf((await call("GET", "/api/workflows")).text).get("without")!.hasConversationContext, false);
});

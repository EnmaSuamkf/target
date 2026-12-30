/**
 * The owner server of the change-agent QA: a fake target-server for the hub's sync. A linked hub registers with it and
 * takes its owner's permissions from the answers (register and heartbeat carry the `owner` object); the QA sets which
 * permissions the owner has, and the hub enforces them from the next heartbeat. It answers only the sync routes the hub
 * uses; it verifies no signature. Plain Node, built-ins only.
 */
import * as http from "node:http";
import { freePort } from "./stack.mjs";

/** The permissions the cases use: every one of them is granted during set-up, and each case removes one at a time. */
export const WORKFLOW_PERMISSIONS = [
	"client.workflows.create",
	"client.workflows.steps.add",
	"client.workflows.steps.edit",
	"client.workflows.execute",
	"client.workflows.manage",
];

export class OwnerServer {
	constructor() {
		this.permissions = [...WORKFLOW_PERMISSIONS];
		this.ownerId = "qa-ca-owner";
		this.server = null;
		this.url = "";
		this.requests = [];
	}

	async start(used) {
		const port = await freePort(used);
		this.url = `http://127.0.0.1:${port}`;
		this.server = http.createServer((req, res) => {
			const chunks = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				const pathname = (req.url || "").split("?")[0];
				this.requests.push(`${req.method} ${pathname}`);
				const send = (status, body) => {
					res.writeHead(status, { "content-type": "application/json" });
					res.end(JSON.stringify(body));
				};
				if (req.method === "POST" && pathname === "/api/sync/register") {
					return send(200, { client_id: "qa-ca-client", client_token: "qa-ca-client-token", owner: this.owner() });
				}
				if (req.method === "POST" && pathname === "/api/sync/heartbeat") {
					return send(200, { owner: this.owner() });
				}
				if (req.method === "GET" && pathname === "/api/sync/commands") {
					return send(200, { commands: [] });
				}
				if (req.method === "POST" && pathname === "/api/sync/events") {
					return send(200, { accepted: [], rejected: [] });
				}
				return send(404, { error: "not_found" });
			});
		});
		await new Promise((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(port, "127.0.0.1", resolve);
		});
		return this.url;
	}

	/** The owner object the sync answers carry: its id, its permissions, and no granted groups. */
	owner() {
		return { id: this.ownerId, permissions: [...this.permissions], granted: { groups: [] } };
	}

	/** The permissions the owner has from the next heartbeat on. */
	setPermissions(list) {
		this.permissions = [...list];
	}

	stop() {
		this.server?.close();
	}
}

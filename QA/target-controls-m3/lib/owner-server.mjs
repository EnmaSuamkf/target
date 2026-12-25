/**
 * A fake owner for C1: the hub's sync client (hub/sync.ts) registers with it and sends heartbeats, and each answer carries
 * an `owner` with the permissions the hub enforces (hub/owner-permissions.ts). The script can take one permission away
 * and give it back, so the hub's real enforcement path answers 403 naming the missing permission. Plain Node, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import * as path from "node:path";
import { freePort } from "../../target-controls-m1/lib/stack.mjs";

/** Every client permission the hub checks (its quoted `client.*` ids, outside its tests). */
export const ALL_PERMISSIONS = [
	"client.memory.edit",
	"client.pipelines.create",
	"client.pipelines.delete",
	"client.pipelines.edit",
	"client.pipelines.export",
	"client.pipelines.import",
	"client.pipelines.sync",
	"client.rci.create",
	"client.rci.delete",
	"client.rci.edit",
	"client.rci.export",
	"client.rci.import",
	"client.rci.sync",
	"client.read",
	"client.targets.manage",
	"client.templates.create",
	"client.templates.delete",
	"client.templates.edit",
	"client.templates.export",
	"client.templates.import",
	"client.templates.sync",
	"client.workflows.create",
	"client.workflows.execute",
	"client.workflows.manage",
	"client.workflows.steps.add",
	"client.workflows.steps.edit",
];

/**
 * Starts the fake owner on a free port. `set(list)` changes the permissions it reports from the next answer on.
 * Its answers are not signed: the hub's device credential is written by writeOwnerLinked, and nothing here checks it.
 */
export async function startOwnerServer({ used }) {
	const port = await freePort(used);
	let permissions = [...ALL_PERMISSIONS];
	const server = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const urlPath = (req.url ?? "").split("?")[0];
			const owner = { id: "qa-owner", permissions: [...permissions], granted: { groups: [] } };
			const body =
				urlPath === "/api/sync/register"
					? { client_id: "qa-owner-client", owner }
					: urlPath === "/api/sync/heartbeat"
						? { owner }
						: urlPath === "/api/sync/commands"
							? { commands: [] }
							: {};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	return {
		url: `http://127.0.0.1:${port}`,
		set(list) {
			permissions = [...list];
		},
		async stop() {
			server.closeAllConnections?.();
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

/**
 * The device link of a hub that is linked to the fake owner: state `connected`, with a real Ed25519 key pair and the
 * scopes the sync client needs. It is written into the pair's home before the hub starts.
 */
export function writeOwnerLinked(pair, origin) {
	const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
	const now = new Date().toISOString();
	const link = {
		version: 1,
		state: "connected",
		origin,
		deviceName: "QA simulated device",
		publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		idempotencyKey: "qa-owner-idempotency-key",
		requestId: null,
		pollingCredential: null,
		expiresAt: null,
		pollAfterSeconds: null,
		deviceId: "qa-owner-device",
		deviceSecret: crypto.randomBytes(32).toString("hex"),
		scopes: ["ingest:write", "sync:write"],
		credentialVersion: 1,
		createdAt: now,
		updatedAt: now,
		connectedAt: now,
	};
	fs.writeFileSync(path.join(pair.targetHome, "device-link.json"), `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The target-server of C14: ../target-server itself, run from its own folder as a child of the QA script, on a free port.
 * Its databases, its working directory (the file mail outbox) and its key stay in the run's temporary folder: both
 * databases are set by TARGET_SERVER_DB and TARGET_CONTROL_DB, the dev key sits beside the first, and the server's
 * working directory is a folder of the run. TARGET_SKIP_UI_STALE_CHECK=1 makes it serve the dashboard already built in
 * its public/dist (documented in its README.md); nothing is built and no file of the folder is written.
 * The folder is listed before and after the run (every file, with its size and date, except node_modules and .git,
 * which are compared as one entry each: git can change the date of .git). Plain Node, built-ins only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort, NODE, stopChild, waitFor } from "../../target-controls-m1/lib/stack.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The target-server folder: a sibling of the repository. */
export const TARGET_SERVER_DIR = path.resolve(HERE, "..", "..", "..", "..", "target-server");
/** The default administrator of a fresh target-server database (test/helpers.mjs of that folder). */
export const ADMIN = { email: "admin@admin.com", password: "password-target-server" };

/**
 * Every entry of the target-server folder: `relative/path size mtime` for a file, `relative/path/ dir mtime` for a folder.
 * node_modules and .git are entries of their own (no descent into them). Symbolic links are listed, not followed.
 */
export function folderListing() {
	const out = [];
	const walk = (dir, rel) => {
		for (const name of fs.readdirSync(dir).sort()) {
			const full = path.join(dir, name);
			const entry = rel === "" ? name : `${rel}/${name}`;
			const st = fs.lstatSync(full);
			if (st.isDirectory()) {
				out.push(`${entry}/ dir ${st.mtimeMs}`);
				if (name !== "node_modules" && name !== ".git") walk(full, entry);
			} else {
				out.push(`${entry} ${st.size} ${st.mtimeMs}`);
			}
		}
	};
	walk(TARGET_SERVER_DIR, "");
	return out;
}

/** The environment a child of the QA script gets (no operator variables, HOME in the run's folder). */
function childEnv(extra) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_|^TARGET_|^AWB_|^QA_/i.test(key)) delete env[key];
	}
	return { ...env, ...extra };
}

/**
 * Starts the target-server of `dir` (the folder, run in place) with its files in `root` (the run's temporary folder).
 * Returns its base URL, a login cookie, its database path and the child (stopped by `stop`). Throws when it does not answer in time.
 */
export async function startTargetServer({ root, used, logsDir, dir, logName = "target-server.log" }) {
	const port = await freePort(used);
	const base = `http://127.0.0.1:${port}`;
	const home = path.join(root, "ts-home");
	const cwd = path.join(root, "ts-cwd");
	const dbPath = path.join(root, "server.db");
	fs.mkdirSync(home, { recursive: true, mode: 0o700 });
	fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const out = fs.openSync(path.join(logsDir, logName), "a");
	const child = spawn(NODE, [path.join(dir, "server.mjs")], {
		cwd,
		env: childEnv({
			HOME: home,
			PORT: String(port),
			HOST: "127.0.0.1",
			TARGET_SERVER_DB: dbPath,
			TARGET_CONTROL_DB: path.join(root, "control.db"),
			TARGET_MAIL_TRANSPORT: "file",
			TARGET_SKIP_UI_STALE_CHECK: "1",
		}),
		stdio: ["ignore", out, out],
	});
	fs.closeSync(out);
	await waitFor("target-server answers", async () => (await fetch(`${base}/api/auth/status`, { signal: AbortSignal.timeout(2000) })).status > 0, 90_000);
	const cookie = await loginCookie(base);
	return {
		base,
		cookie,
		child,
		dbPath,
		async stop() {
			await stopChild(child);
		},
	};
}

/** Signs in with an email and a password (the default administrator, unless given); returns the session cookie. */
export async function loginCookie(base, email = ADMIN.email, password = ADMIN.password) {
	const res = await fetch(`${base}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ email, password }),
		signal: AbortSignal.timeout(20_000),
	});
	const cookies = res.headers.getSetCookie?.() ?? [];
	const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
	if (res.status !== 200 || !cookie) throw new Error(`target-server sign in: HTTP ${res.status}`);
	return cookie;
}

/** A GET of the target-server API with the session cookie; { status, json }. */
export async function tsGet(ts, urlPath) {
	const res = await fetch(`${ts.base}${urlPath}`, { headers: { accept: "application/json", cookie: ts.cookie }, signal: AbortSignal.timeout(20_000) });
	const text = await res.text();
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = { raw: text.slice(0, 120) };
	}
	return { status: res.status, json };
}

/** The target-server's view of one Target (matched by its id, as the hub reports it), or null. */
export async function tsTarget(ts, targetId) {
	const list = await tsGet(ts, "/api/targets");
	const found = (list.json?.targets ?? []).find((t) => t.targetId === targetId || t.id === targetId);
	return found ?? null;
}

/** Waits until the target-server shows the Target with one of the display statuses; returns its entry. */
export function waitTsStatus(ts, targetId, statuses, what, timeoutMs = 90_000) {
	return waitFor(`${what}: target-server shows ${statuses.join(" or ")}`, async () => {
		const entry = await tsTarget(ts, targetId);
		return entry && statuses.includes(entry.displayStatus) ? entry : null;
	}, timeoutMs, 1000);
}

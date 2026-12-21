/**
 * What the quota providers that ask a local CLI share (quota-codex.ts,
 * quota-copilot.ts): finding the CLI's binary and ending its process tree.
 */
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** `name` on PATH, else next to the node binary (where an nvm global install puts it). null when none is executable. */
export function findCliBinary(name: string): string | null {
	const file = process.platform === "win32" ? `${name}.exe` : name;
	const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	dirs.push(path.dirname(process.execPath));
	for (const dir of dirs) {
		const candidate = path.join(dir, file);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {
			// not here
		}
	}
	return null;
}

/** The child runs in its own process group (detached), so the whole group goes, not just the CLI. */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {
			// group already gone or not a group leader: fall back to the child itself
		}
	}
	try {
		child.kill(signal);
	} catch {
		// already exited
	}
}

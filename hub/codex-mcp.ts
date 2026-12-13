import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import type { SyncAction, SyncOptions } from "./agent-sync.ts";
import { targetDir } from "./config.ts";

// Let Codex own its TOML serialization. The launcher reads the current token
// at startup so secrets never appear in CLI arguments or Codex configuration.
export function syncCodex(home: string, entry: string, hub: string, options: SyncOptions): SyncAction {
	const dir = (!options.homeDir && process.env.CODEX_HOME) || path.join(home, ".codex");
	const result = (action: SyncAction["action"], detail?: string): SyncAction => ({
		harness: "codex",
		path: path.join(dir, "config.toml"),
		action,
		detail,
	});
	const cli = (...args: string[]) =>
		spawnSync("codex", ["mcp", ...args], {
			env: { ...process.env, HOME: home, CODEX_HOME: dir },
			encoding: "utf8",
			timeout: 10000,
		});
	if (!fs.existsSync(dir)) {
		if (options.remove) return result("unchanged");
		if (options.dryRun) return result("synced");
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		} catch {
			return result("failed", "codex_home_failed");
		}
	}
	const list = cli("list", "--json");
	if (list.status !== 0) return result("failed", "codex_list_failed");
	try {
		const existing = JSON.parse(list.stdout).find((s: { name: string }) => s.name === "target");
		const transport = existing?.transport;
		if (existing && transport?.env?.TARGET_MANAGED !== "target" && !options.force) return result("skipped", "unmanaged_entry");
		if (options.remove) {
			if (!existing) return result("unchanged");
			return options.dryRun || cli("remove", "target").status === 0 ? result("removed") : result("failed", "codex_remove_failed");
		}
		const config = path.join(options.homeDir ? path.join(home, ".target") : targetDir(), "config.json");
		const env = { TARGET_MANAGED: "target", TARGET_CONFIG_FILE: config, TARGET_HUB_URL: hub };
		if (
			transport?.command === process.execPath &&
			transport.args?.[0] === entry &&
			Object.entries(env).every(([k, v]) => transport.env?.[k] === v)
		)
			return result("unchanged");
		const flags = Object.entries(env).flatMap(([k, v]) => ["--env", k + "=" + v]);
		return options.dryRun || cli("add", "target", ...flags, "--", process.execPath, entry).status === 0
			? result("synced")
			: result("failed", "codex_add_failed");
	} catch {
		return result("failed", "codex_invalid_list");
	}
}

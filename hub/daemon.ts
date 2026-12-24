#!/usr/bin/env node
/**
 * The Target Project hub daemon entry point. Run directly (`node hub/daemon.ts`) or via
 * `target start`; stays alive serving the API + UI and receiving awb's
 * step-result callbacks.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { refreshAvailableRunners, refreshDockerAvailable, refreshDockerGitHubToken } from "./awb.ts";
import { ensureBundledCatalog } from "./bundled-bootstrap.ts";
import { isInsecureReportUrl, loadConfig } from "./config.ts";
import { redactSecrets, registerSecret } from "./redact.ts";
import { rememberStoredTcpTokens } from "./tcp-store.ts";
import { listWorkflows } from "./db.ts";
import { ensureMemory } from "./memory.ts";
import { loadEffectiveReportConfig, loadEffectiveSyncConfig } from "./remote-config.ts";
import { emitHeartbeat, flush } from "./reporter.ts";
import { startScheduler } from "./scheduler.ts";
import { initSyncStateCache, runSyncTick } from "./sync.ts";
import { createServer } from "./server.ts";
import { reportTargets } from "./target-report.ts";
import { deliverAllPendingWakes, installTargetWakes } from "./target-wake.ts";
import { installTargetStart, resolveStartAttemptsAtBoot } from "./target-start.ts";
import { retryRemoteDisconnect } from "./device-link-client.ts";
import {
	announceWorkflows,
	autoArchive,
	expireStale,
	failCommandStepsLeftByRestart,
	rearmQuotaWaits,
	reconcileOrphanRetryWaits,
	runQuotaWaitTick,
	startQuotaWaitTicker,
} from "./workflow.ts";
import { TARGET_VERSION } from "./version.ts";

function log(message: string, type: "info" | "warning" | "error" = "info"): void {
	const prefix = type === "error" ? "[error]" : type === "warning" ? "[warn]" : "[info]";
	// Callback tokens travel in `?token=`. Strip them before they reach the log.
	console.log(`${prefix} ${redactSecrets(message)}`);
}

/**
 * How often the daemon sweeps for stalled steps on its own. The sweep also runs
 * on every workflow GET, but that only happens while someone has the UI open —
 * a hung step on an unattended hub would otherwise never be noticed (and never
 * free its workdir lock). A minute is far below any timeout, so the extra cost
 * is one throttled filesystem probe per in-flight step.
 */
const SWEEP_INTERVAL_MS = 60_000;
const REMOTE_CLEANUP_RETRY_INTERVAL_MS = 30_000;
// How often the agent-CLI and docker availability caches are refreshed in the background.
const AVAILABILITY_REFRESH_INTERVAL_MS = 60_000;

export function startHub(): void {
	const cfg = loadConfig();
	// The admin token is also TOKEN_1 of the bundled Target Management pack.
	// Register it before any log line so a later message cannot keep the value.
	registerSecret(cfg.adminToken);
	try {
		const { tcp, resourceSet } = ensureBundledCatalog(cfg);
		log(`bundled catalog: TCP '${tcp.name}', resource set '${resourceSet.name}'`);
	} catch (err) {
		log(`bundled catalog import failed: ${String(err)}`, "warning");
	}
	// The operator's workflow memory (docs/memory.md): the folder and each file
	// missing from it come from the repo seed. An existing file is never touched.
	try {
		const { dir, created } = ensureMemory();
		if (created.length > 0) log(`memory: created ${created.map((name) => `${name}.md`).join(", ")} in ${dir} from the seed`);
	} catch (err) {
		log(`memory setup failed: ${String(err)}`, "warning");
	}
	try {
		rememberStoredTcpTokens();
	} catch (err) {
		log(`tcp token redaction setup failed: ${String(err)}`, "warning");
	}
	// Targets: from here on, a milestone that becomes done or failed wakes its
	// Target's planner (target-wake.ts). Installed before the restart checks
	// below, which can fail a workflow — and with it a milestone.
	installTargetWakes(cfg, log);
	// Start Target (target-start.ts): a launch the previous process left in flight is
	// resolved from what was stored, before anything can launch. Nothing is dispatched here.
	installTargetStart(cfg, log);
	try {
		const resolved = resolveStartAttemptsAtBoot(log);
		if (resolved > 0) log(`resolved ${resolved} Start Target launch(es) left by the previous run`, "warning");
	} catch (err) {
		log(`Start Target restart check failed: ${String(err)}`, "warning");
	}
	// Existing copilot docker workflows pick up the token the hub resolves now
	// (best effort; every dispatch refreshes it again).
	try {
		for (const workflow of listWorkflows()) refreshDockerGitHubToken(workflow.hookUrl);
	} catch (err) {
		log(`copilot token refresh at startup failed: ${String(err)}`, "warning");
	}
	// Before the server takes requests and before the first sweep: a command step
	// left `running` by the previous hub process has no live run to wait for.
	try {
		const failed = failCommandStepsLeftByRestart(log);
		if (failed > 0) log(`failed ${failed} command step(s) left running by a restart`, "warning");
	} catch (err) {
		log(`command step restart check failed: ${String(err)}`, "warning");
	}
	// The same moment, for retry waits: a wait does not survive the process that
	// held its timer. Cleared and paused here, never re-dispatched (plan 4.2.5). A wait
	// of a paused Target is held instead, with its reason, and the work it owed is held
	// (target-pause.ts): nothing launches here.
	try {
		const interrupted = reconcileOrphanRetryWaits(log);
		if (interrupted > 0) log(`cleared ${interrupted} retry wait(s) interrupted by a restart`, "warning");
	} catch (err) {
		log(`retry wait restart check failed: ${String(err)}`, "warning");
	}
	// Quota waits (usage protection), unlike retry waits, outlive the process:
	// they are persisted, so boot re-arms them and never clears them. The tick
	// rechecks every unpaused wait whose next check has come on the wall clock,
	// so one whose time passed while the hub was down (or the laptop slept) is
	// rechecked right after boot, and then every QUOTA_WAIT_TICK_MS.
	try {
		const rearmed = rearmQuotaWaits(log);
		if (rearmed.length > 0) log(`re-armed ${rearmed.length} quota wait(s) left by the previous run`);
	} catch (err) {
		log(`quota wait re-arm failed: ${String(err)}`, "warning");
	}
	startQuotaWaitTicker(cfg, log);
	void runQuotaWaitTick(cfg, log, "boot").catch((err: unknown) => log(`boot quota wait recheck failed: ${String(err)}`, "warning"));
	const server = createServer(cfg, log);
	server.listen(cfg.port, cfg.host, () => {
		log(`target hub v${TARGET_VERSION} listening on http://${cfg.host}:${cfg.port}`);
		log("admin token is kept in the hub config file and is not written to this log");
		// Wakes the previous process queued but never delivered (it stopped first).
		// Once listening: the planner's run calls back into this server.
		void deliverAllPendingWakes()
			.then((delivered) => {
				if (delivered > 0) log(`delivered ${delivered} pending target wake(s) left by the previous run`);
			})
			.catch((err) => log(`pending target wake delivery failed: ${String(err)}`, "warning"));
	});
	void retryRemoteDisconnect().catch(() => {});
	const cleanupRetry = setInterval(() => {
		void retryRemoteDisconnect().catch(() => {});
	}, REMOTE_CLEANUP_RETRY_INTERVAL_MS);
	cleanupRetry.unref();
	// `unref` so the timer never keeps the process alive on its own; a sweep that
	// throws must not take the daemon down with it.
	const sweep = setInterval(() => {
		try {
			expireStale(cfg, log);
		} catch (err) {
			log(`stale-step sweep failed: ${String(err)}`, "warning");
		}
		// Separate try: a failing stale sweep must not stop archiving, nor vice versa.
		try {
			const archived = autoArchive();
			if (archived.length > 0) log(`auto-archived ${archived.length} workflow(s): ${archived.join(", ")}`);
		} catch (err) {
			log(`auto-archive sweep failed: ${String(err)}`, "warning");
		}
	}, SWEEP_INTERVAL_MS);
	sweep.unref();

	// Availability (agent CLIs, docker) is answered from a cache that the create
	// form and the sync payload read synchronously. Fill it now, so the first
	// requests have an answer, and keep it fresh on a timer; the probes are
	// asynchronous, so a slow CLI never holds up the event loop.
	const refreshAvailability = () => {
		void refreshAvailableRunners().catch((err) => log(`availability refresh failed: ${String(err)}`, "warning"));
		void refreshDockerAvailable(true).catch((err) => log(`docker availability refresh failed: ${String(err)}`, "warning"));
	};
	refreshAvailability();
	const availabilityRefresh = setInterval(refreshAvailability, AVAILABILITY_REFRESH_INTERVAL_MS);
	availabilityRefresh.unref();

	// Scheduled workflows: one tick now (boot) and one every 30s. Boot matters:
	// a run that came due while the hub was down is reported missed (or fired,
	// inside the grace window) right away rather than half a minute later.
	startScheduler(cfg, log);

	// Activity reporting: drain the durable event queue on an interval and emit a
	// periodic heartbeat. A linked device derives this from its persisted origin;
	// an unlinked installation may still use the legacy TARGET_REPORT_URL path.
	const report = loadEffectiveReportConfig();
	if (report.enabled) {
		log(`activity reporting enabled → ${report.url} (every ${report.intervalMs}ms)`);
		if (isInsecureReportUrl(report.url)) {
			log("TARGET_REPORT_URL is plaintext http:// to a non-loopback host — prefer https", "warning");
		}
	}
	const startedAt = Date.now();
	let reportingAnnounced = false;
	// Always retain the lightweight timer: a device can become linked while the
	// daemon is already running. It performs no network or queue work unless an
	// effective linked/legacy report configuration is enabled.
	const flusher = setInterval(() => {
		const current = loadEffectiveReportConfig();
		if (!current.enabled) {
			reportingAnnounced = false;
			return;
		}
		if (!reportingAnnounced) {
			try {
				announceWorkflows();
				reportingAnnounced = true;
			} catch (err) {
				log(`workflow announce failed: ${String(err)}`, "warning");
			}
		}
		// Targets whose snapshot changed and log entries not sent yet (target-report.ts),
		// queued right before the flush so they leave on this tick.
		try {
			reportTargets(current);
		} catch (err) {
			log(`target report failed: ${String(err)}`, "warning");
		}
		try {
			emitHeartbeat({ workflowsTotal: listWorkflows().length, uptimeMs: Date.now() - startedAt }, current);
		} catch (err) {
			log(`heartbeat emit failed: ${String(err)}`, "warning");
		}
		void flush({ config: current, log }).catch((err) => log(`report flush failed: ${String(err)}`, "warning"));
	}, report.intervalMs);
	flusher.unref();

	// Remote sync: register/heartbeat, poll server commands, apply locally, ack.
	const syncCfg = loadEffectiveSyncConfig();
	if (syncCfg.enabled) {
		log(`remote sync enabled → ${syncCfg.url} (every ${syncCfg.intervalMs}ms)`);
		if (isInsecureReportUrl(syncCfg.url)) {
			log("TARGET_SYNC_URL is plaintext http:// to a non-loopback host — prefer https", "warning");
		}
	}
	initSyncStateCache();
	const syncLoop = setInterval(() => {
		const current = loadEffectiveSyncConfig();
		if (!current.enabled) return;
		void runSyncTick({ config: current, hubConfig: cfg, log }).catch((err) =>
			log(`remote sync tick failed: ${String(err)}`, "warning"),
		);
	}, syncCfg.intervalMs);
	syncLoop.unref();
	// First tick soon after startup so a server-enqueued command materializes quickly.
	setTimeout(() => {
		const current = loadEffectiveSyncConfig();
		if (!current.enabled) return;
		void runSyncTick({ config: current, hubConfig: cfg, log }).catch((err) =>
			log(`remote sync tick failed: ${String(err)}`, "warning"),
		);
	}, 2_000).unref();

	server.on("error", (err) => {
		log(`server error: ${String(err)}`, "error");
		process.exitCode = 1;
	});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	startHub();
}

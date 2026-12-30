/**
 * The hub's boot, in the order daemon.ts runs it. What the previous process left is repaired before the server takes
 * requests (`runRestartRepairs`): a Start Target launch left in flight, command steps left running, retry waits, the
 * operations a stop left in flight of a resuming Target, and the quota waits. What starts once the server listens
 * (`runAfterListen`) is the releases of the resuming Targets, then the wakes the previous process never delivered.
 * The daemon and the boot tests call these same functions, so the tests run the sequence the daemon runs.
 */
import type { HubConfig } from "./config.ts";
import type { Logger } from "./runner.ts";
import { resolveStartAttemptsAtBoot } from "./target-start.ts";
import { deliverAllPendingWakes } from "./target-wake.ts";
import {
	failCommandStepsLeftByRestart,
	followSentHeldWorkAtBoot,
	rearmQuotaWaits,
	reconcileOrphanRetryWaits,
	settlePendingAgentChanges,
	startResumingTargetsAtBoot,
} from "./workflow.ts";

/** What the restart repairs did, by kind (0 for each that found nothing to do). */
export interface RestartRepairs {
	startAttempts: number;
	failedCommands: number;
	interruptedRetries: number;
	followed: number;
	rearmed: number;
}

/** The repairs of what the previous process left, before the server takes requests. Each one is isolated: a failure is logged, and the next runs. */
export function runRestartRepairs(log: Logger): RestartRepairs {
	const repairs: RestartRepairs = { startAttempts: 0, failedCommands: 0, interruptedRetries: 0, followed: 0, rearmed: 0 };
	// Start Target (target-start.ts): a launch the previous process left in flight is resolved from what was stored,
	// before anything can launch. Nothing is dispatched here.
	try {
		repairs.startAttempts = resolveStartAttemptsAtBoot(log);
		if (repairs.startAttempts > 0) log(`resolved ${repairs.startAttempts} Start Target launch(es) left by the previous run`, "warning");
	} catch (err) {
		log(`Start Target restart check failed: ${String(err)}`, "warning");
	}
	// Pipelines cut by the restart: a command step left `running` by the previous hub process has no live run to wait for.
	try {
		repairs.failedCommands = failCommandStepsLeftByRestart(log);
		if (repairs.failedCommands > 0) log(`failed ${repairs.failedCommands} command step(s) left running by a restart`, "warning");
	} catch (err) {
		log(`command step restart check failed: ${String(err)}`, "warning");
	}
	// Waiting retries: a wait does not survive the process that held its timer. Cleared and paused, never re-dispatched
	// (plan 4.2.5). A wait of a paused Target is held instead, with its reason (target-pause.ts): nothing launches here.
	try {
		repairs.interruptedRetries = reconcileOrphanRetryWaits(log);
		if (repairs.interruptedRetries > 0) log(`cleared ${repairs.interruptedRetries} retry wait(s) interrupted by a restart`, "warning");
	} catch (err) {
		log(`retry wait restart check failed: ${String(err)}`, "warning");
	}
	// Agent changes a stop left pending (workflow.ts): applied, once, to the workflows at rest now, after what was in flight
	// was settled above. The others apply when their work ends. A quota wait applies at its first tick (it rechecks the new agent).
	try {
		const applied = settlePendingAgentChanges(log);
		if (applied > 0) log(`applied ${applied} agent change(s) left pending by the previous run`);
	} catch (err) {
		log(`agent change restart check failed: ${String(err)}`, "warning");
	}
	// A Target whose resume a stop left stored: what the stop left in flight is followed (a request that may have reached
	// the broker is never sent again) or kept for its release, which starts once the server listens (runAfterListen).
	try {
		repairs.followed = followSentHeldWorkAtBoot(log);
		if (repairs.followed > 0) log(`followed ${repairs.followed} held operation(s) of a resuming Target that were sent before the stop`, "warning");
	} catch (err) {
		log(`resuming Target restart check failed: ${String(err)}`, "warning");
	}
	// Quota waits (usage protection) outlive the process: they are re-armed, never cleared. The first tick rechecks the
	// ones whose time passed while the hub was down (the daemon runs it right after this).
	try {
		repairs.rearmed = rearmQuotaWaits(log).length;
		if (repairs.rearmed > 0) log(`re-armed ${repairs.rearmed} quota wait(s) left by the previous run`);
	} catch (err) {
		log(`quota wait re-arm failed: ${String(err)}`, "warning");
	}
	return repairs;
}

/**
 * What starts once the server listens: the releases of the resuming Targets (each asks the broker first), then the
 * wakes the previous process queued but never delivered (a Target's wakes wait for its release, which delivers them).
 */
export async function runAfterListen(cfg: HubConfig, log: Logger): Promise<{ released: number; wakes: number }> {
	let released = 0;
	try {
		released = startResumingTargetsAtBoot(cfg, log);
	} catch (err) {
		log(`resuming Target release at boot failed: ${String(err)}`, "warning");
	}
	let wakes = 0;
	try {
		wakes = await deliverAllPendingWakes();
		if (wakes > 0) log(`delivered ${wakes} pending target wake(s) left by the previous run`);
	} catch (err) {
		log(`pending target wake delivery failed: ${String(err)}`, "warning");
	}
	return { released, wakes };
}

import { useEffect, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { HostCapabilities, RunnerAvailability, RunnerModel, SandboxAvailability } from "../api/types.ts";

/**
 * What this machine can run: which agent CLIs are installed, which sandboxes
 * work, and the models each agent may use.
 *
 * Asked for in two requests. The first is cheap and is what the Agent and
 * Sandbox pickers wait for; the second lists the models, which makes the hub
 * read each CLI's config (see `listHostCapabilities`). So nothing is asked
 * until a component that needs it is on screen, and the answers are shared for
 * a minute: a template with five standalone steps asks once, not five times.
 */
export interface HostCapabilitiesState {
	/** Null until the first answer lands. */
	runners: RunnerAvailability[] | null;
	sandboxes: SandboxAvailability[] | null;
	/** Enabled models per agent; null until the second answer lands. */
	models: Partial<Record<string, RunnerModel[]>> | null;
	failed: boolean;
	modelsFailed: boolean;
}

const FRESH_MS = 60_000;

type Question = "host" | "models";
const asked: Partial<Record<Question, { at: number; answer: Promise<HostCapabilities> }>> = {};

function ask(question: Question): Promise<HostCapabilities> {
	const previous = asked[question];
	if (previous && Date.now() - previous.at < FRESH_MS) return previous.answer;
	const entry = { at: Date.now(), answer: listHostCapabilities({ models: question === "models" }) };
	asked[question] = entry;
	// A failure is not an answer worth keeping: the next one to ask tries again.
	entry.answer.catch(() => {
		if (asked[question] === entry) delete asked[question];
	});
	return entry.answer;
}

const NOTHING_YET: HostCapabilitiesState = {
	runners: null,
	sandboxes: null,
	models: null,
	failed: false,
	modelsFailed: false,
};

export function useHostCapabilities(): HostCapabilitiesState {
	const [state, setState] = useState<HostCapabilitiesState>(NOTHING_YET);

	useEffect(() => {
		let live = true;
		const update = (patch: Partial<HostCapabilitiesState>): void => {
			if (live) setState((current) => ({ ...current, ...patch }));
		};
		ask("host").then(
			(caps) => update({ runners: caps.runners, sandboxes: caps.sandboxes }),
			() => update({ failed: true }),
		);
		ask("models").then(
			(caps) => {
				const models: Partial<Record<string, RunnerModel[]>> = {};
				for (const runner of caps.runners) models[runner.id] = runner.models ?? [];
				update({ models });
			},
			() => update({ modelsFailed: true }),
		);
		return () => {
			live = false;
		};
	}, []);

	return state;
}

/**
 * Only the cheap half of `useHostCapabilities`: the agents, with the effort
 * levels each takes (`efforts`), and never the model catalog, which makes the
 * hub read each CLI's config. Shared with it through the same cache. Null until
 * the answer lands, and when it could not be had: then no Effort picker is drawn.
 */
export function useHostRunners(): RunnerAvailability[] | null {
	const [runners, setRunners] = useState<RunnerAvailability[] | null>(null);
	useEffect(() => {
		let live = true;
		ask("host").then(
			(caps) => {
				if (live) setRunners(caps.runners);
			},
			() => undefined,
		);
		return () => {
			live = false;
		};
	}, []);
	return runners;
}

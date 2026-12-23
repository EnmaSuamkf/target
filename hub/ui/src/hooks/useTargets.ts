import { useEffect, useRef, useState } from "react";
import { getTarget, listTargets } from "../api/client.ts";
import type { TargetDetail, TargetSummary } from "../api/types.ts";
import {
	nextTargetsFetchIn,
	pendingDetailRequests,
	shouldAskForTargets,
	TARGETS_REFRESH_MS,
	type WorkflowsView,
} from "../lib/workflowGroups.ts";

/**
 * The Targets list for a picker (the New workflow form, the workflow's Target
 * editor), loaded while `enabled`. Archived Targets are left out: new work is
 * not added to them.
 */
export function useTargetList(enabled: boolean): { targets: TargetSummary[]; loading: boolean; error: string | null } {
	const [targets, setTargets] = useState<TargetSummary[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		listTargets()
			.then((list) => {
				if (!cancelled) setTargets(list);
			})
			.catch((err: unknown) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [enabled]);

	return { targets, loading, error };
}

/**
 * One Target's detail (its milestones and their workflows), reloaded whenever
 * `targetId` or `refreshKey` changes. Null while there is none or it loads.
 */
export function useTargetDetail(targetId: string | null, refreshKey = ""): { detail: TargetDetail | null; loading: boolean } {
	const [detail, setDetail] = useState<TargetDetail | null>(null);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		if (!targetId) {
			setDetail(null);
			return;
		}
		let cancelled = false;
		setLoading(true);
		getTarget(targetId)
			.then((next) => {
				if (!cancelled) setDetail(next);
			})
			.catch(() => {
				if (!cancelled) setDetail(null);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [targetId, refreshKey]);

	// A detail for another Target is never shown while the new one loads.
	return { detail: detail && detail.id === targetId ? detail : null, loading };
}

/** Whether the tab is in front: a background tab asks the hub for nothing extra. */
export function usePageVisible(): boolean {
	const read = (): boolean => typeof document === "undefined" || document.visibilityState === "visible";
	const [visible, setVisible] = useState(read);
	useEffect(() => {
		const onChange = (): void => setVisible(read());
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	return visible;
}

/**
 * GET /api/targets for the Grouped "All workflows" page: asked when the page
 * turns Grouped (with a Target group on it) and then at most every 10 s, only
 * while it stays Grouped, visible and with a Target group. Its own timer, not
 * the 2 s workflow poll. A failure (403, 500, an older hub) is silent: the
 * panels are built from the workflows alone, and the last list that loaded is
 * kept. The last time it was asked survives a switch to Flat and back, so
 * toggling never asks sooner than 10 s.
 */
export function useGroupTargetSummaries(
	input: { view: WorkflowsView; hasTargetGroup: boolean },
	onLoad: (targets: TargetSummary[]) => void,
): void {
	const visible = usePageVisible();
	const active = shouldAskForTargets({ view: input.view, visible, hasTargetGroup: input.hasTargetGroup });
	const lastAskedAt = useRef<number | null>(null);
	const onLoadRef = useRef(onLoad);
	onLoadRef.current = onLoad;

	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tick = async (): Promise<void> => {
			if (cancelled) return;
			const wait = nextTargetsFetchIn(lastAskedAt.current, Date.now());
			if (wait > 0) {
				timer = setTimeout(() => void tick(), wait);
				return;
			}
			lastAskedAt.current = Date.now();
			try {
				// Archived Targets too: one can still have workflows on the page.
				const targets = await listTargets({ archived: "include" });
				if (!cancelled) onLoadRef.current(targets);
			} catch {
				// Built from the workflows alone: no error, no empty page.
			}
			if (!cancelled) timer = setTimeout(() => void tick(), TARGETS_REFRESH_MS);
		};
		void tick();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [active]);
}

/**
 * GET /api/targets/:id (the titles of planned milestones, for the "Next" line)
 * for each request: an expanded Target with planned milestones, asked again
 * only when that Target's `updatedAt` changes. A failure leaves the panel
 * without its "Next" line until the Target changes.
 */
export function useGroupTargetDetails(
	requests: readonly { id: string; updatedAt: string }[],
	onLoad: (detail: TargetDetail) => void,
): void {
	const asked = useRef(new Map<string, string>());
	const onLoadRef = useRef(onLoad);
	onLoadRef.current = onLoad;
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	const key = requests.map((r) => `${r.id}@${r.updatedAt}`).join("|");
	useEffect(() => {
		for (const r of pendingDetailRequests(requests, asked.current)) {
			asked.current.set(r.id, r.updatedAt);
			getTarget(r.id)
				.then((detail) => {
					// Only the answer to the latest request for this Target: an older one
					// that arrives last must not overwrite the newer planned milestones.
					if (mounted.current && asked.current.get(r.id) === r.updatedAt) onLoadRef.current(detail);
				})
				.catch(() => {
					// No "Next" line for this Target, and no error.
				});
		}
		// `key` is what changes: `requests` is a new array on every poll.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key]);
}

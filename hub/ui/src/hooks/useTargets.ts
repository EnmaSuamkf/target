import { useEffect, useState } from "react";
import { getTarget, listTargets } from "../api/client.ts";
import type { TargetDetail, TargetSummary } from "../api/types.ts";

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

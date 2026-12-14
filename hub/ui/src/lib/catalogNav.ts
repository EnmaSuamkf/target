/** Top-level views that appear in the header / bottom nav. */
export type NavView = "workflows" | "templates" | "tcps" | "rci" | "pipelines" | "memory" | "settings";

/**
 * Header (desktop) and bottom bar (phone) order. "memory" is the operator's
 * workflow memory (Catalog → Memory, docs/memory.md): always shown, like
 * Pipelines, because it is not a synced catalog that Settings can hide.
 */
export const NAV_VIEWS: readonly NavView[] = ["workflows", "templates", "tcps", "rci", "pipelines", "memory", "settings"];

/** Omits TCP and/or RCI catalog tabs when the corresponding settings flag is off. */
export function filterCatalogNavViews(showTcpCatalog: boolean, showRciCatalog: boolean): readonly NavView[] {
	return NAV_VIEWS.filter((item) => {
		if (item === "tcps") return showTcpCatalog;
		if (item === "rci") return showRciCatalog;
		return true;
	});
}

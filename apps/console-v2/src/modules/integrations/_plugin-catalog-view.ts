// _plugin-catalog-view.ts: the catalog's list or cards choice, kept on this device.
export type CatalogView = 'list' | 'cards';

export const CATALOG_VIEW_KEY = 'console-v2.plugin-catalog.view';

export function readCatalogView(): CatalogView {
  try {
    return localStorage.getItem(CATALOG_VIEW_KEY) === 'cards' ? 'cards' : 'list';
  } catch {
    return 'list';
  }
}

export function saveCatalogView(view: CatalogView): void {
  try {
    localStorage.setItem(CATALOG_VIEW_KEY, view);
  } catch {
    /* The choice still applies until the page closes. */
  }
}

/** Lowest health first; integrations without a health read go last. */
export function byHealth<T extends { health: number | null; name: string }>(a: T, b: T): number {
  return (a.health ?? Infinity) - (b.health ?? Infinity) || a.name.localeCompare(b.name);
}

// _reset-saved-columns.ts: lets a new default column set reach people who opened the table before.
// The table saves column visibility on first render, so old browsers would keep every column on.

/** Once per browser, forgets the default view's saved columns. Saved views, sorting and filters stay. */
export function resetSavedDefaultColumns(viewKey: string, revision: string): void {
  try {
    const marker = `console-v2.columns.${viewKey}`;
    if (localStorage.getItem(marker) === revision) return;
    const storageKey = `demo-v2.view.${viewKey}`;
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as
      | { views?: Record<string, { cols?: unknown }> }
      | null;
    if (saved?.views?.default?.cols) {
      delete saved.views.default.cols;
      localStorage.setItem(storageKey, JSON.stringify(saved));
    }
    localStorage.setItem(marker, revision);
  } catch {
    // Storage can be blocked or hold an old shape. The table then keeps what it had.
  }
}

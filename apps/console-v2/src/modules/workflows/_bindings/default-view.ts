import { NARROW_QUERY } from '../_shared/use-media';

/**
 * Groups the bindings table by area the first time it is opened. DataTable
 * ignores its `defaultView` prop because it always starts from a stored view,
 * so this writes that first view. A view the user has saved is never touched.
 * Phones start ungrouped: the group headings leave no room there for the columns.
 */
export function groupByAreaOnFirstOpen(viewKey: string): void {
  const key = `demo-v2.view.${viewKey}`;
  try {
    if (localStorage.getItem(key)) return;
    if (window.matchMedia?.(NARROW_QUERY)?.matches) return;
    localStorage.setItem(
      key,
      JSON.stringify({ activeViewId: 'default', views: { default: { name: 'Default', groupBy: 'area' } } }),
    );
  } catch {
    // Storage can be blocked; the table then opens ungrouped, still sorted by area.
  }
}

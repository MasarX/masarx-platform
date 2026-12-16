// decision-labels.ts: catalog labels for the `decision_log` values the status bar and the dashboard
// decision feed show (#2465, #2466). A value the catalog lacks returns null, so each caller picks a
// fallback that never prints a raw stored value in Arabic.
import type { Translate } from './i18n-catalog';

/**
 * The catalog string at `path.<value>`, or null. Catalog paths split on dots, so a stored
 * `integration_plugin.set_binding` reads the key `integration_plugin_set_binding`.
 */
export function catalogLabel(t: Translate, path: string, value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  return t(`${path}.${raw.replace(/[^A-Za-z0-9_]/g, '_')}`, '') || null;
}

/** The decision category label, such as "Route assignment"; null when the catalog has none. */
export function decisionCategoryLabel(value: unknown, t: Translate): string | null {
  return catalogLabel(t, 'decisionLabel.category', value);
}

/** The resource type label, such as "Route run"; null when the catalog has none. */
export function decisionResourceLabel(value: unknown, t: Translate): string | null {
  return catalogLabel(t, 'decisionLabel.resource', value);
}

/** The winning scope's name, such as "tenant", from the scope pill catalog, or null. */
export function decisionScopeName(value: unknown, t: Translate): string | null {
  return catalogLabel(t, 'scopePill.type', value);
}

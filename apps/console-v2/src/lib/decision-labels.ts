// Catalog labels shared by the activity feeds, policy ladder and dispatch views.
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

/** Use the same rule names for the policy ladder and its winning rule. */
export function policyScopeLabel(value: unknown, t: Translate): string {
  const scope = typeof value === 'string' ? value.toLowerCase() : '';
  return catalogLabel(t, 'dashboard.scope', scope) ?? t('dashboard.scope.other');
}

export function stopKindLabel(value: unknown, t: Translate): string {
  const kind = value === 'return_to_origin' ? 'rto' : value;
  return catalogLabel(t, 'dispatch.stopKind', kind) ?? t('dispatch.scanner.stopKindFallback');
}

export function assignmentLabel(value: unknown, t: Translate): string {
  return catalogLabel(t, 'dispatch.assignmentLabel', value) ?? t('common.notAvailable');
}

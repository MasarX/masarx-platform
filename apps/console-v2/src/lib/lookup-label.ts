import { extractLookupLabelMaps, resolveLookupValueLabel } from '@masarx/ui/resource-utils';

/**
 * A lookup row's label in the active language. English shows the row's own label. Arabic uses the row's Arabic label,
 * then the shared lookup-value catalog for its category, as the signed-in role label does (#2261), and falls back to
 * the row's label so a value a tenant added without an Arabic name still reads as a name.
 */
export function localizedLookupLabel(
  category: string,
  row: { value: unknown; label: string; label_ar?: string | null; metadata?: Record<string, unknown> | null },
  locale: string,
): string {
  if (locale !== 'ar') return row.label;
  const value = String(row.value ?? '');
  const { lookupLabels, lookupLabelsAr } = extractLookupLabelMaps([{ ...row, value }]);
  return (
    resolveLookupValueLabel(value, {
      locale,
      formatOptions: {
        lookup_category: category,
        lookup_labels: lookupLabels,
        lookup_labels_ar: lookupLabelsAr,
      },
    }) ?? row.label
  );
}

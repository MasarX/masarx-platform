import { createUiTranslator } from "./i18n";
import { extractLookupLabelMaps, resolveLookupValueLabel, type LookupLabelRow } from "./resource-utils";

/** The governed lookup category whose rows name each role key. */
export const ROLE_LOOKUP_CATEGORY = "user_type";

type RoleLabelOptions = Parameters<typeof createUiTranslator>[1] & {
  /** The `user_type` lookup rows; their labels win over the shared catalog's `ui.resourceDetail.values.user_type`. */
  lookupRows?: readonly LookupLabelRow[] | null;
};

/**
 * The signed-in user's role as the `user_type` lookup names it, in the active language: the lookup row label, else
 * the shared lookup-value catalog, else the translated "Team member" fallback; never the raw key (#2261). A row with
 * only an English label therefore reads "Team member" in Arabic, never English text. Display only: access stays
 * decided on the server.
 */
export function resolveUiRoleLabel(roleKey: string | null | undefined, options: RoleLabelOptions = {}): string {
  const { lookupRows, ...translatorOptions } = options;
  const { lookupLabels, lookupLabelsAr } = extractLookupLabelMaps(lookupRows);
  const label = roleKey?.trim()
    ? resolveLookupValueLabel(roleKey, {
        locale: translatorOptions.locale,
        formatOptions: {
          lookup_category: ROLE_LOOKUP_CATEGORY,
          lookup_labels: lookupLabels,
          lookup_labels_ar: lookupLabelsAr,
        },
      })
    : null;
  return label ?? createUiTranslator("ui.signedInRole", translatorOptions)("fallback");
}

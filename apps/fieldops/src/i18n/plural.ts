export type FieldOpsPluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

/** CLDR cardinal category for the shipped FieldOps catalogs (en, ar); Hermes has no Intl.PluralRules. */
export function selectFieldOpsPluralCategory(locale: string, count: number): FieldOpsPluralCategory {
  const normalized = Number.isFinite(count) ? Math.abs(count) : 0;
  if (locale.trim().toLowerCase().split(/[-_]/, 1)[0] !== "ar") return normalized === 1 ? "one" : "other";
  if (!Number.isInteger(normalized)) return "other";
  if (normalized === 0) return "zero";
  if (normalized === 1) return "one";
  if (normalized === 2) return "two";
  const rem = normalized % 100;
  if (rem >= 3 && rem <= 10) return "few";
  if (rem >= 11) return "many";
  return "other";
}

const SUFFIX = { zero: "Zero", one: "One", two: "Two", few: "Few", many: "Many", other: "Other" } as const;
type PluralSuffix = (typeof SUFFIX)[FieldOpsPluralCategory];

/**
 * The catalog form `<prefix><Category>` for a count, for example `parcelCountTwo`.
 * The one and two categories are exactly 1 and 2, so their forms carry no count:
 * Arabic says "طرد واحد" and "طردان", English writes "1 parcel" and "2 parcels".
 */
export function selectFieldOpsPluralForm<P extends string>(
  forms: Readonly<Record<`${NoInfer<P>}${PluralSuffix}`, string>>,
  prefix: P,
  locale: string,
  count: number,
): string {
  const entries: Readonly<Record<string, string>> = forms;
  return entries[`${prefix}${SUFFIX[selectFieldOpsPluralCategory(locale, count)]}`]!;
}

/** The same choice for a catalog function's inline forms; a category left out uses `other`. */
export function selectFieldOpsPluralText(
  locale: string,
  count: number,
  forms: Readonly<Partial<Record<FieldOpsPluralCategory, string>> & { other: string }>,
): string {
  return forms[selectFieldOpsPluralCategory(locale, count)] ?? forms.other;
}

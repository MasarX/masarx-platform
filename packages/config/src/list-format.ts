export type ListFormatType = "conjunction" | "disjunction" | "unit";

/**
 * Joins visible list items with the locale's own list pattern, so Arabic text gets
 * "،" and "و" instead of a Latin comma. "unit" keeps English as "a, b, c".
 * Joins nobody reads (keys, logs, query values, input text) keep a plain join.
 */
export function formatList(items: readonly string[], locale: string, type: ListFormatType = "unit"): string {
  const ListFormat = (globalThis.Intl as { ListFormat?: typeof Intl.ListFormat } | undefined)?.ListFormat;
  if (ListFormat) return new ListFormat(locale, { type, style: "long" }).format(items);
  // shortcut: Hermes (FieldOps) has no Intl.ListFormat, so only the comma follows the language; drop when Hermes ships it.
  return items.join(locale.toLowerCase().startsWith("ar") ? "، " : ", ");
}

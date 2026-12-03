/** The separators an app's catalog gives for a runtime without Intl.ListFormat: `pair` joins two items, `separator` three or more. */
export type ListSeparators = { readonly pair: string; readonly separator: string };

/**
 * Joins visible list items with the locale's CLDR "unit" list pattern: English "a, b, c",
 * Arabic "أ وب" and "أ، وب، وج". Each item is converted as Array#join did, because callers
 * pass arrays read from JSON that are typed but not checked as strings.
 * Where the runtime has no Intl.ListFormat (Hermes in FieldOps), `fallback` gives the same
 * pattern from the app's catalog; every web runtime the apps support ships Intl.ListFormat.
 * Joins nobody reads (keys, logs, query values, input text) keep a plain join.
 */
export function formatList(items: readonly string[], locale: string, fallback?: ListSeparators): string {
  const values = Array.from(items, (item: unknown) => (item == null ? "" : String(item)));
  const ListFormat = (globalThis.Intl as { ListFormat?: typeof Intl.ListFormat } | undefined)?.ListFormat;
  if (ListFormat) return new ListFormat(locale, { type: "unit", style: "long" }).format(values);
  // Web callers pass no fallback: this line is reached only by a runtime the apps do not support.
  if (!fallback) return values.join(", ");
  return values.join(values.length === 2 ? fallback.pair : fallback.separator);
}

/**
 * Joins distinct fields of one record, such as "name | code" or "engine / router". That is not
 * a list, so the separator stays; in Arabic each field is a first-strong isolate (U+2068..U+2069)
 * so a Latin code beside Arabic text keeps its place, as utils.ts does for ids.
 */
export function joinFields(fields: readonly string[], separator: string, locale: string): string {
  const isolate = locale.toLowerCase().split("-")[0] === "ar";
  return fields.map((field) => (isolate ? `\u2068${field}\u2069` : field)).join(separator);
}

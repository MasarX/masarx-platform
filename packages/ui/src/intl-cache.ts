type FormatterOptions = Intl.NumberFormatOptions | Intl.DateTimeFormatOptions | undefined;

const numberFormatterCache = new Map<string, Intl.NumberFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function serializeOptions(options: FormatterOptions) {
  if (!options) return "";
  return JSON.stringify(
    Object.entries(options)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
  );
}

function formatterKey(locale: string | string[], options: FormatterOptions) {
  return `${JSON.stringify(locale)}:${serializeOptions(options)}`;
}

/** Reuse immutable Intl formatters across renders and repeated cell values. */
export function getCachedNumberFormatter(
  locale: string | string[],
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const key = formatterKey(locale, options);
  const cached = numberFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.NumberFormat(locale, options);
  numberFormatterCache.set(key, formatter);
  return formatter;
}

/** Reuse immutable Intl formatters across renders and repeated date values. */
export function getCachedDateTimeFormatter(
  locale: string | string[],
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = formatterKey(locale, options);
  const cached = dateTimeFormatterCache.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, options);
  dateTimeFormatterCache.set(key, formatter);
  return formatter;
}

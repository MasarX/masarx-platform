const FSI = "\u2068";
const PDI = "\u2069";

function isWrappedInSingleFsiIsolate(value: string): boolean {
  if (!value.startsWith(FSI) || !value.endsWith(PDI)) return false;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "\u2066" || ch === "\u2067" || ch === FSI) {
      depth += 1;
    } else if (ch === PDI) {
      depth -= 1;
      if (depth === 0 && i < value.length - 1) return false;
    }
  }
  return depth === 0;
}

function isArabicLocale(locale: string): boolean {
  return locale.trim().toLowerCase().split(/[-_]/, 1)[0] === "ar";
}

/**
 * Isolate a mixed-direction user or record value with Unicode First-Strong
 * Isolate (U+2068) and Pop Directional Isolate (U+2069) so surrounding Arabic
 * text and punctuation do not reorder around it (#1225).
 *
 * Idempotent on values already enclosed by a single outer FSI..PDI pair, and
 * leaves empty strings unchanged. When `locale` is supplied, isolates only for
 * Arabic (`ar*`) locales.
 */
export function isolateFieldOpsValue(value: string, locale?: string): string {
  if (value === "") return "";
  if (locale !== undefined && !isArabicLocale(locale)) return value;
  if (isWrappedInSingleFsiIsolate(value)) return value;
  return FSI + value + PDI;
}

/**
 * Interpolate `{key}` placeholders in a FieldOps catalog template, wrapping
 * each substituted value through `isolateFieldOpsValue` for `locale`.
 * Single-pass replacement keeps `$` and `{other}` tokens in values literal.
 */
export function formatFieldOpsTemplate(
  template: string,
  values: Readonly<Record<string, string | number>>,
  locale?: string,
): string {
  const effectiveLocale = locale ?? "en";
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (!Object.hasOwn(values, key)) return match;
    return isolateFieldOpsValue(String(values[key]), effectiveLocale);
  });
}

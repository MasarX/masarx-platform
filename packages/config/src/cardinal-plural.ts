export type CardinalPluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

// English and Arabic cardinal rules from Unicode CLDR. Hermes lacks Intl.PluralRules.
export function selectCardinalPlural(locale: "en" | "ar", count: number): CardinalPluralCategory {
  const n = Math.abs(count);
  if (n === 1) return "one";
  if (locale === "en") return "other";
  if (n === 0) return "zero";
  if (n === 2) return "two";
  if (!Number.isInteger(n)) return "other";
  const remainder = n % 100;
  if (remainder >= 3 && remainder <= 10) return "few";
  if (remainder >= 11) return "many";
  return "other";
}

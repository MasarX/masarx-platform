import { selectCardinalPlural } from "@masarx/config";
import { formatNumber, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
import type { LocaleCode } from "./index";

const cardinal = /\{(\w+), plural, ((?:(?:zero|one|two|few|many|other) \{(?:[^{}]|\{\w+\})*\} ?)+)\}/gu;
const forms = /(zero|one|two|few|many|other) \{((?:[^{}]|\{\w+\})*)\}/gu;

/** Render catalog cardinal blocks, their # values, and named ICU arguments on Hermes. */
export function formatFieldOpsMessage(
  locale: LocaleCode,
  message: string,
  values: Readonly<Record<string, string | number>>,
): string {
  const number = (value: number) => formatNumber(STATIC_NUMERAL_SYSTEM, value, locale, { useGrouping: false });
  const selected = message.replace(cardinal, (_block, name: string, options: string) => {
    const count = values[name];
    if (typeof count !== "number") throw new TypeError("Missing numeric message argument " + name);
    const variants = new Map(Array.from(options.matchAll(forms), ([, category, text]) => [category, text] as const));
    const text = variants.get(selectCardinalPlural(locale, count)) ?? variants.get("other");
    if (text === undefined) throw new TypeError("Missing other plural form for " + name);
    return text.replaceAll("#", number(count));
  });
  return selected.replace(/\{(\w+)\}/gu, (_argument, name: string) => {
    const value = values[name];
    if (value === undefined) throw new TypeError("Missing message argument " + name);
    return typeof value === "number" ? number(value) : value;
  });
}

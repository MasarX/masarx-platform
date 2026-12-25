// Words the server sends as codes or fixed English: service levels, box counts, weights,
// lookup labels and stop activity. This file turns them into the display language.

import {
  getStrings,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type createFieldOpsTimeFormatter,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import type { MobileV2LookupValue } from "./mobile-v2-rpc-hooks";
import type { MobileV2StopTimelineEntry } from "./mobile-v2-stop-screen";

const PART_SEPARATOR = " · ";
const ARABIC_LETTER = /[\u0621-\u064A]/;

function catalogText(catalog: object, key: string): string | null {
  const value: unknown = Object.hasOwn(catalog, key) ? (catalog as Record<string, unknown>)[key] : null;
  return typeof value === "string" ? value : null;
}

/** "express" reads as its service level, "box 2" as a box count, "~1.2 kg" as a weight. Other text stays. */
export function localizeMobileV2ServerPart(part: string, locale: string): string {
  const text = part.trim();
  const strings = getStrings(resolveLocaleCode(locale));
  const service = catalogText(strings.taskControls.serviceLevels, text.toLowerCase());
  if (service !== null) return service;
  const boxes = /^box (\d+)$/i.exec(text)?.[1];
  if (boxes !== undefined) {
    return selectFieldOpsPluralForm(strings.taskControls, "boxCount", locale, Number(boxes))
      .replace("{count}", () => formatMobileV2Number(Number(boxes), locale));
  }
  const weight = /^(~?)(\d+(?:\.\d+)?) kg$/.exec(text);
  if (weight?.[2] !== undefined) {
    return `${weight[1]}${formatMobileV2Number(Number(weight[2]), locale)} ${strings.units.kg}`;
  }
  return text;
}

export function localizeMobileV2ServerText(text: string, locale: string): string {
  return text.split(PART_SEPARATOR.trim()).map((part) => localizeMobileV2ServerPart(part, locale))
    .filter((part) => part !== "").join(PART_SEPARATOR);
}

/**
 * Lookup rows in Arabic: the server's own Arabic text first, then the app's text for a known
 * code, then the server's label. Other languages keep the server's label.
 */
export function localizeMobileV2LookupValues(
  rows: ReadonlyArray<MobileV2LookupValue>,
  catalog: Readonly<Record<string, { readonly label: string; readonly description: string }>>,
  locale: string,
): ReadonlyArray<MobileV2LookupValue> {
  if (resolveLocaleCode(locale) !== "ar") return rows;
  return rows.map((row) => {
    const known = Object.hasOwn(catalog, row.value) ? catalog[row.value] : undefined;
    const pick = (key: "label_ar" | "description_ar", base: string | undefined, fallback: string | undefined) => {
      const server = row.metadata?.[key];
      if (typeof server === "string" && server.trim() !== "") return server.trim();
      return base !== undefined && ARABIC_LETTER.test(base) ? base : fallback;
    };
    const label = pick("label_ar", row.label, known?.label) ?? row.label;
    // An Arabic label never sits above English help text.
    const description = pick("description_ar", row.description, known?.description);
    const { description: _english, ...rest } = row;
    return { ...rest, label, ...(description !== undefined ? { description } : {}) };
  });
}

/** Codes with no space: `shipment_created_notification`, `route_run.departed`. */
const INTERNAL_CODE = /^[a-z0-9]+(?:[_.:-][a-z0-9]+)*$/;
const INTERNAL_WORD = /[a-z0-9]_[a-z0-9]/i;

/**
 * The stop's activity in plain words. A known event key gives the text. An unknown code, or a
 * message that names one, is internal and is not shown.
 */
export function resolveMobileV2StopActivity(
  timeline: ReadonlyArray<MobileV2StopTimelineEntry>,
  locale: string,
  clock?: ReturnType<typeof createFieldOpsTimeFormatter>,
): ReadonlyArray<MobileV2StopTimelineEntry> {
  const labels = getStrings(resolveLocaleCode(locale)).stop.activityLabels;
  return timeline.flatMap((entry) => {
    const key = entry.key ?? entry.label;
    const outcome = entry.outcome ?? (entry.tone === "danger" ? "failed" : entry.tone === "warning" ? "partial" : "delivered");
    const label = catalogText(labels, `${key}_${outcome}`) ?? catalogText(labels, key)
      ?? (entry.key === undefined && !INTERNAL_CODE.test(key) && !INTERNAL_WORD.test(key) ? entry.label : null);
    if (label === null) return [];
    const at = entry.at === undefined ? null : new Date(entry.at);
    const time = at !== null && !Number.isNaN(at.getTime()) && clock !== undefined && clock.timeZone !== null
      ? clock.format(at)
      : entry.time;
    return [{ ...entry, label, time }];
  });
}

// payload-count.ts: the one "N items / N details" summary for a nested payload value (#1270).
// The CLDR plural category comes from `tCount` (Intl.PluralRules on the active locale), so Arabic
// reads "عنصر واحد" for one and "عنصران" for two, and English reads "1 item" and "2 items".

/** `tCount` from `useI18n`/`useTCount`, or `englishTCount` outside a provider. */
export type TranslateCount = (path: string, count: number) => string;

/** Counts an array's entries as items and an object's keys as details. */
export function formatPayloadCount(value: object, tCount: TranslateCount): string {
  return Array.isArray(value)
    ? tCount('common.payloadCount.items', value.length)
    : tCount('common.payloadCount.details', Object.keys(value).length);
}

const INTERNAL_ID = /^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z]+(_[a-z0-9]+)+)$/i;

/** True for a database id (a UUID or `usr_dr_khalid`), which operators never quote. */
export function isInternalId(value: unknown): boolean {
  return INTERNAL_ID.test(String(value ?? '').trim());
}

/** Readable text as it is; a missing value or an internal id reads as `word`. */
export function nameOrWord(value: unknown, word: string): string {
  const text = String(value ?? '').trim();
  return !text || isInternalId(text) ? word : text;
}

export function humanizeToken(value: unknown, fallback = 'Not set'): string {
  if (value == null) return fallback;
  const raw = String(value).trim();
  if (!raw) return fallback;

  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._:/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!spaced) return fallback;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

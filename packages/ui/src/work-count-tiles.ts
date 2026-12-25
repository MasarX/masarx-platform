// Both dashboards use this selector for filtered queues and the generic
// list fallback when the viewer has no applicable queue (#2322).

/** The home screen shows at most this many work counts. */
export const MAX_WORK_COUNT_TILES = 4;

export type WorkCountCandidate = {
  /** Read resource key the count belongs to. */
  key: string;
  label: string;
  /** The list the tile opens; a candidate without one is left out. */
  href: string | null | undefined;
  count: number | null | undefined;
  /** Optional second line, for example the part assigned to the viewer. */
  detail?: string | null;
};

export type WorkCountTile = {
  key: string;
  label: string;
  href: string;
  count: number;
  detail: string | null;
};

const RESOURCE_PATH = /\/resources\/([^/?#]+)/i;

/** Lower-cased resource key, or null for an empty value. */
export function normalizeWorkResourceKey(value?: string | null) {
  const normalized =
    typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized || null;
}

/** The resource key a navigation link opens (`/resources/<key>`), or null. */
export function resourceKeyFromNavigationHref(href?: string | null) {
  if (!href) return null;
  const match = href.match(RESOURCE_PATH);
  return match ? normalizeWorkResourceKey(match[1]) : null;
}

/**
 * Keeps the candidates, in the given order, that have a readable count and a list to open, one per
 * resource, up to `limit`. A count of zero is kept: it tells the viewer the list is clear.
 */
export function selectWorkCountTiles(
  candidates: WorkCountCandidate[],
  limit: number = MAX_WORK_COUNT_TILES,
): WorkCountTile[] {
  const max =
    Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : MAX_WORK_COUNT_TILES;
  const seen = new Set<string>();
  const tiles: WorkCountTile[] = [];
  for (const candidate of candidates) {
    if (tiles.length >= max) break;
    const key = normalizeWorkResourceKey(candidate.key);
    const href =
      typeof candidate.href === "string" ? candidate.href.trim() : "";
    const label =
      typeof candidate.label === "string" ? candidate.label.trim() : "";
    const count = candidate.count;
    if (!key || seen.has(key) || !href || !label) continue;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      continue;
    seen.add(key);
    const detail =
      typeof candidate.detail === "string" ? candidate.detail.trim() : "";
    tiles.push({ key, label, href, count, detail: detail || null });
  }
  return tiles;
}

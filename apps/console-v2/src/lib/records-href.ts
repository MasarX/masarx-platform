/** The records list for one registry resource, with its filters (`f`) and open record (`focus`). */
export function recordsHref(resource: string, params: Record<string, string | undefined> = {}): string {
  const search = new URLSearchParams(
    Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  return `/platform/records/${encodeURIComponent(resource)}${search.size ? `?${search}` : ''}`;
}

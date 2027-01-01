import { z } from "zod";

const keys = [
  "q",
  "category",
  "action",
  "outcome",
  "resource_type",
  "correlation_id",
  "from",
  "to",
];

export function auditFilters(get: (key: string) => string | undefined | null) {
  return Object.fromEntries(
    keys
      .map((key) => [key, get(key)?.trim() ?? ""])
      .filter(([, value]) => value),
  );
}

// Keep the original timestamp: JS Date would discard PostgreSQL microseconds.
export const auditCursor = z.object({
  created_at: z.iso.datetime({ offset: true }).max(32),
  id: z.guid(),
});

export function nextPage(filters: Record<string, string>, cursor: unknown) {
  const parsed = auditCursor.safeParse(cursor);
  if (!parsed.success) return null;
  return `/audit?${new URLSearchParams({ ...filters, before_at: parsed.data.created_at, before_id: parsed.data.id })}`;
}

export const pendingExport = z.object({
  id: z.guid(),
  status: z.enum(["queued", "running"]),
});

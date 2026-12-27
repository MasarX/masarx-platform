import type { UiResourceList, UiSort } from "./index";

export type UiResourceCursor = {
  sort_key: string;
  sort_direction: "asc" | "desc";
  sort_value: string | number | boolean | null;
  id: string;
};

export type UiListResourceOptions = {
  cursor?: UiResourceCursor | string | null;
};

export type UiListResourceRpcArgs = {
  p_resource: string;
  p_filters: Record<string, unknown>;
  p_limit: number;
  p_offset: number;
  p_sort: UiSort | null;
};

export type UiResourceFeedPageRequest = {
  limit: number;
  offset: number;
  sort?: UiSort | null;
  cursor?: UiResourceCursor | null;
};

function encodeBase64Url(input: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(input, "utf8").toString("base64url");
  }
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(token: string): string | null {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(token, "base64url").toString("utf8");
    }
    const padded = token.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (token.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function isValidSortValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

function validateCursorObject(raw: unknown): UiResourceCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sortKey = typeof record.sort_key === "string" ? record.sort_key.trim() : "";
  const sortDirection = typeof record.sort_direction === "string" ? record.sort_direction.toLowerCase() : "";
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const sortValue = "sort_value" in record ? record.sort_value : null;

  if (!sortKey || (sortDirection !== "asc" && sortDirection !== "desc") || !id || !isValidSortValue(sortValue)) {
    return null;
  }

  return {
    sort_key: sortKey,
    sort_direction: sortDirection,
    sort_value: sortValue,
    id,
  };
}

export function encodeResourceCursor(cursor: UiResourceCursor): string {
  const normalized = validateCursorObject(cursor);
  if (!normalized) {
    throw new Error("Invalid resource pagination cursor.");
  }
  return encodeBase64Url(JSON.stringify(normalized));
}

export function decodeResourceCursor(token: string): UiResourceCursor | null {
  const decoded = decodeBase64Url(token.trim());
  if (!decoded) return null;
  try {
    return validateCursorObject(JSON.parse(decoded));
  } catch {
    return null;
  }
}

export function normalizeResourceCursor(
  input?: UiResourceCursor | string | null
): UiResourceCursor | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const parsed = decodeResourceCursor(trimmed);
    if (!parsed) {
      throw new Error("Invalid resource pagination cursor.");
    }
    return parsed;
  }
  const normalized = validateCursorObject(input);
  if (!normalized) {
    throw new Error("Invalid resource pagination cursor.");
  }
  return normalized;
}

export function buildListResourceArgs(
  resource: string,
  filters?: Record<string, unknown>,
  limit: number = 50,
  offset: number = 0,
  sort?: UiSort | null,
  options?: UiListResourceOptions | null
): UiListResourceRpcArgs {
  const rawCursor = options?.cursor !== undefined ? options.cursor : sort?.cursor;
  const cursor = normalizeResourceCursor(rawCursor);

  if (!cursor) {
    return {
      p_resource: resource,
      p_filters: filters ?? {},
      p_limit: limit,
      p_offset: offset,
      p_sort: sort ?? null,
    };
  }

  const nextSort: UiSort = {
    ...(sort ?? { key: cursor.sort_key, direction: cursor.sort_direction }),
    key: sort?.key || cursor.sort_key,
    direction: sort?.direction ?? cursor.sort_direction,
    cursor,
  };

  return {
    p_resource: resource,
    p_filters: filters ?? {},
    p_limit: limit,
    p_offset: 0,
    p_sort: nextSort,
  };
}

export async function* iterateResourceFeed(params: {
  fetchPage: (page: UiResourceFeedPageRequest) => Promise<UiResourceList>;
  limit?: number;
  initialOffset?: number;
  initialCursor?: UiResourceCursor | string | null;
  sort?: UiSort | null;
  maxPages?: number;
}): AsyncGenerator<UiResourceList, void, unknown> {
  const limit = Math.max(1, Math.trunc(params.limit ?? 50));
  const maxPages = Math.max(1, Math.trunc(params.maxPages ?? 100));
  let cursor = normalizeResourceCursor(params.initialCursor);
  let offset = cursor ? 0 : Math.max(0, Math.trunc(params.initialOffset ?? 0));

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await params.fetchPage({
      limit,
      offset: cursor ? 0 : offset,
      sort: params.sort ?? null,
      cursor,
    });
    yield page;

    const itemCount = Array.isArray(page.items) ? page.items.length : 0;
    if (page.has_more === false || itemCount === 0) {
      break;
    }

    const nextCursor = page.next_cursor ? normalizeResourceCursor(page.next_cursor) : null;
    if (nextCursor) {
      cursor = nextCursor;
      offset = 0;
      continue;
    }

    // Legacy backend fallback when next_cursor is not returned.
    if (itemCount < limit) {
      break;
    }
    cursor = null;
    offset += itemCount;
  }
}

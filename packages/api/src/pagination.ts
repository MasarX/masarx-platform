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

const ALLOWED_CURSOR_KEYS = new Set(["sort_key", "sort_direction", "sort_value", "id"]);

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
  if (!token || token.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    let bytes: Uint8Array;
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(token, "base64url");
      if (buf.toString("base64url") !== token) return null;
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      const padded =
        token.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (token.length % 4)) % 4);
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const roundTrip = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
      if (roundTrip !== token) return null;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const CURSOR_SORT_NUMBER_PATTERN =
  /"sort_value"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}])/;

function parseCursorPayload(decoded: string): unknown {
  const rawNumber = decoded.match(CURSOR_SORT_NUMBER_PATTERN)?.[1];
  const parsed = JSON.parse(decoded) as unknown;
  if (!rawNumber || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;

  const record = parsed as Record<string, unknown>;
  if (typeof record.sort_value !== "number") return parsed;

  // JSON.parse has already rounded an unsafe number by this point. Keep the raw
  // token as a string whenever converting it to Number would lose its digits.
  const significantDigits = rawNumber.replace(/^[+-]/, "").replace(/[.eE+-]/g, "").replace(/^0+/, "").length;
  const numericValue = Number(rawNumber);
  if (!Number.isFinite(numericValue) || (Number.isInteger(numericValue) && !Number.isSafeInteger(numericValue)) || significantDigits > 15) {
    record.sort_value = rawNumber;
  }
  return parsed;
}

function isSafeCursorNumber(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  if (Number.isInteger(value)) return Number.isSafeInteger(value);
  const significantDigits = String(value)
    .replace(/^[+-]/, "")
    .replace(/[.eE+-]/g, "")
    .replace(/^0+/, "").length;
  return significantDigits <= 15;
}

function isValidSortValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && isSafeCursorNumber(value)) ||
    typeof value === "boolean"
  );
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function validateCursorObject(raw: unknown): UiResourceCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== ALLOWED_CURSOR_KEYS.size || keys.some((key) => !ALLOWED_CURSOR_KEYS.has(key))) {
    return null;
  }
  if (!hasOwn(record, "sort_key") || !hasOwn(record, "sort_direction") || !hasOwn(record, "sort_value") || !hasOwn(record, "id")) {
    return null;
  }

  const sortKey = typeof record.sort_key === "string" ? record.sort_key.trim() : "";
  const sortDirection =
    typeof record.sort_direction === "string" ? record.sort_direction.toLowerCase() : "";
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const sortValue = record.sort_value;

  if (
    !sortKey ||
    (sortDirection !== "asc" && sortDirection !== "desc") ||
    !id ||
    !isValidSortValue(sortValue)
  ) {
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
  if (typeof token !== "string") return null;
  const decoded = decodeBase64Url(token.trim());
  if (!decoded) return null;
  try {
    return validateCursorObject(parseCursorPayload(decoded));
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
    if (!trimmed) {
      throw new Error("Invalid resource pagination cursor.");
    }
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

const auditReadRpcs = {
  ui_list_resource_v1: "ui_list_audit_changes_v1",
  ui_resource_metrics_v1: "ui_audit_change_metrics_v1",
  ui_get_resource_v1: "ui_get_audit_change_v1",
} as const;

// Keep the shared filter, sort and cursor payload intact. Audit RPCs bind
// their own resource and must never fall back to a generic read on failure.
export function resourceReadRequest(
  fn: keyof typeof auditReadRpcs,
  args: { p_resource: string } & Record<string, unknown>
): [string, Record<string, unknown>] {
  const { p_resource: resource, ...params } = args;
  return resource === "audit_table_changes" ? [auditReadRpcs[fn], params] : [fn, args];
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
    if (sort && Object.prototype.hasOwnProperty.call(sort, "cursor")) {
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(sort)) {
        if (key !== "cursor") {
          rest[key] = value;
        }
      }
      return {
        p_resource: resource,
        p_filters: filters ?? {},
        p_limit: limit,
        p_offset: offset,
        p_sort: Object.keys(rest).length > 0 ? (rest as UiSort) : null,
      };
    }
    return {
      p_resource: resource,
      p_filters: filters ?? {},
      p_limit: limit,
      p_offset: offset,
      p_sort: sort ?? null,
    };
  }

  if (typeof sort?.group_key === "string" && sort.group_key.trim()) {
    throw new Error("Cursor pagination is not supported with group_key.");
  }

  const requestedKey = typeof sort?.key === "string" ? sort.key.trim() : "";
  if (requestedKey && requestedKey !== cursor.sort_key) {
    throw new Error("Cursor sort_key does not match sort.key.");
  }

  const requestedDirection =
    typeof sort?.direction === "string" ? sort.direction.trim().toLowerCase() : "";
  if (requestedDirection && requestedDirection !== cursor.sort_direction) {
    throw new Error("Cursor sort_direction does not match sort.direction.");
  }

  const nextSort: UiSort = {
    ...(sort ?? { key: cursor.sort_key, direction: cursor.sort_direction }),
    key: cursor.sort_key,
    direction: cursor.sort_direction,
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
  const startedWithCursor = cursor !== null;
  let offset = startedWithCursor ? 0 : Math.max(0, Math.trunc(params.initialOffset ?? 0));

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await params.fetchPage({
      limit,
      offset: cursor ? 0 : offset,
      sort: params.sort ?? null,
      cursor,
    });
    yield page;

    const itemCount = Array.isArray(page.items) ? page.items.length : 0;
    if (!startedWithCursor) {
      offset += itemCount;
    }

    if (page.has_more === false || itemCount === 0) {
      break;
    }

    const hasNextCursor = page.next_cursor !== undefined && page.next_cursor !== null;
    const nextCursor = hasNextCursor ? normalizeResourceCursor(page.next_cursor) : null;
    if (nextCursor) {
      cursor = nextCursor;
      continue;
    }

    if (page.has_more === true) {
      if (startedWithCursor) {
        throw new Error("Cannot continue cursor-seeded feed without next_cursor.");
      }
      // Backend declined to emit a cursor (e.g. repeated resource ids or unprojected default sort);
      // fall back to exact accumulated OFFSET so no rows are skipped.
      cursor = null;
      continue;
    }

    // Legacy backend fallback when has_more and next_cursor are omitted.
    if (itemCount < limit) {
      break;
    }
    if (startedWithCursor) {
      throw new Error("Cannot continue cursor-seeded feed without next_cursor.");
    }
    cursor = null;
  }
}

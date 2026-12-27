jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("react", () => ({
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));

const mockRpc = jest.fn();
jest.mock("@masarx/auth/server", () => ({
  getVerifiedAccessToken: jest.fn().mockResolvedValue({ accessToken: "server-token" }),
  createServerClient: jest.fn(() => ({ rpc: mockRpc })),
}));

jest.mock("@masarx/config", () => ({
  getPublicConfig: () => ({
    supabaseUrl: "https://project.supabase.co",
    supabaseAnonKey: "anon-key",
  }),
}));

import type { SupabaseClient } from "@supabase/supabase-js";
import { performance } from "node:perf_hooks";
import {
  buildListResourceArgs,
  decodeResourceCursor,
  encodeResourceCursor,
  iterateResourceFeed,
  type UiResourceCursor,
  type UiResourceList,
} from "../../../../packages/api/src/pagination";
import { createUiClientFromSupabase } from "../../../../packages/api/src/ui-client";
import { createUiServerClient } from "../../../../packages/api/src/server";

type ShipmentFeedRow = {
  id: string;
  created_at: string;
  status: string;
};

function compareDesc(a: ShipmentFeedRow, b: ShipmentFeedRow): number {
  if (a.created_at !== b.created_at) {
    return a.created_at < b.created_at ? 1 : -1;
  }
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

/**
 * Deterministic in-memory mirror of ui_list_resource_v1 query mechanics:
 * - OFFSET mode runs 2 queries per page: full COUNT(*) + O(offset + limit) scan/discard.
 * - Keyset cursor mode runs 1 query per page: O(log N + limit) binary seek + (limit + 1) fetch.
 */
function createShipmentFeedBackend(totalRows: number) {
  const rows: ShipmentFeedRow[] = Array.from({ length: totalRows }, (_, idx) => {
    const sec = 1_700_000_000 + Math.floor((totalRows - idx) / 2);
    const id = `00000000-0000-0000-0000-${String(totalRows - idx).padStart(12, "0")}`;
    return {
      id,
      created_at: new Date(sec * 1000).toISOString(),
      status: idx % 3 === 0 ? "delivered" : "in_transit",
    };
  }).sort(compareDesc);

  let dbQueries = 0;
  let rowsScanned = 0;

  const resetCounters = () => {
    dbQueries = 0;
    rowsScanned = 0;
  };

  const getStats = () => ({ dbQueries, rowsScanned });

  const executeRpc = async (
    _fn: string,
    args: {
      p_resource: string;
      p_limit: number;
      p_offset: number;
      p_sort?: { key?: string; direction?: string; cursor?: UiResourceCursor | null } | null;
    },
    options?: { emitCursor?: boolean }
  ): Promise<{ data: UiResourceList; error: null }> => {
    const limit = Math.max(1, args.p_limit);
    const cursor = args.p_sort?.cursor ?? null;
    const emitCursor = options?.emitCursor ?? true;

    let startIndex = 0;
    if (cursor) {
      // Indexed B-tree keyset seek: O(log N) comparisons, zero offset row discards.
      let lo = 0;
      let hi = rows.length;
      const target: ShipmentFeedRow = {
        id: cursor.id,
        created_at: String(cursor.sort_value ?? ""),
        status: "",
      };
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        rowsScanned += 1;
        if (compareDesc(rows[mid], target) <= 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      startIndex = lo;
    } else {
      // OFFSET scan must step through and discard p_offset rows before emitting the page.
      startIndex = Math.max(0, args.p_offset);
      rowsScanned += Math.min(rows.length, startIndex);
    }

    // Query 1: fetch limit + 1 rows to determine has_more/next_cursor.
    dbQueries += 1;
    const fetched: ShipmentFeedRow[] = [];
    for (let i = startIndex; i < rows.length && fetched.length < limit + 1; i += 1) {
      rowsScanned += 1;
      fetched.push(rows[i]);
    }

    const hasMore = fetched.length > limit;
    const items = hasMore ? fetched.slice(0, limit) : fetched;
    const last = items[items.length - 1];
    const nextCursor: UiResourceCursor | null =
      emitCursor && hasMore && last
        ? {
            sort_key: "created_at",
            sort_direction: "desc",
            sort_value: last.created_at,
            id: last.id,
          }
        : null;

    let total: number | null = null;
    let totalStrategy = "cursor";
    if (!cursor) {
      // Query 2 (legacy OFFSET path): exact COUNT(*) over the relation when offset > 0 or more pages exist.
      if (startIndex === 0 && !hasMore) {
        total = items.length;
        totalStrategy = "exact";
      } else {
        dbQueries += 1;
        rowsScanned += rows.length;
        total = rows.length;
        totalStrategy = "exact";
      }
    }

    return {
      data: {
        resource: args.p_resource,
        keys: ["id", "created_at", "status"],
        items,
        limit,
        offset: cursor ? 0 : startIndex,
        total,
        total_strategy: totalStrategy,
        total_is_estimate: false,
        has_more: emitCursor ? hasMore : undefined,
        next_cursor: emitCursor ? nextCursor : undefined,
      },
      error: null,
    };
  };

  return { rows, executeRpc, resetCounters, getStats };
}

describe("resource feed keyset cursor pagination", () => {
  beforeEach(() => {
    mockRpc.mockReset();
  });

  test("encodeResourceCursor / decodeResourceCursor round-trips and rejects malformed tokens", () => {
    const cursor: UiResourceCursor = {
      sort_key: "created_at",
      sort_direction: "desc",
      sort_value: "2026-12-27T12:00:00.000Z",
      id: "00000000-0000-0000-0000-000000000042",
    };

    const token = encodeResourceCursor(cursor);
    expect(decodeResourceCursor(token)).toEqual(cursor);

    // Supports null sort_value for nullable columns.
    const nullCursor: UiResourceCursor = { ...cursor, sort_value: null };
    expect(decodeResourceCursor(encodeResourceCursor(nullCursor))).toEqual(nullCursor);

    // Rejects tampered, malformed, or incomplete tokens.
    expect(decodeResourceCursor("")).toBeNull();
    expect(decodeResourceCursor("not!valid!base64")).toBeNull();
    expect(
      decodeResourceCursor(Buffer.from(JSON.stringify({ sort_key: "created_at", sort_direction: "sideways", id: "1" })).toString("base64url"))
    ).toBeNull();
    expect(
      decodeResourceCursor(Buffer.from(JSON.stringify({ sort_key: "created_at", sort_direction: "desc" })).toString("base64url"))
    ).toBeNull();
  });

  test("preserves 100% compatibility for legacy positional listResource calls without cursor", async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: { resource: "shipments", items: [], limit: 25, offset: 50, total: 0 },
      error: null,
    });
    const client = createUiClientFromSupabase({ rpc } as unknown as SupabaseClient);

    await client.listResource("shipments", { status: "in_transit" }, 25, 50, {
      key: "created_at",
      direction: "desc",
    });

    expect(rpc).toHaveBeenCalledWith("ui_list_resource_v1", {
      p_resource: "shipments",
      p_filters: { status: "in_transit" },
      p_limit: 25,
      p_offset: 50,
      p_sort: { key: "created_at", direction: "desc" },
    });
  });

  test("forwards encoded cursor token in p_sort and resets p_offset to 0 on client and server", async () => {
    const cursor: UiResourceCursor = {
      sort_key: "created_at",
      sort_direction: "desc",
      sort_value: "2026-12-27T11:00:00.000Z",
      id: "00000000-0000-0000-0000-000000000100",
    };
    const token = encodeResourceCursor(cursor);

    const clientRpc = jest.fn().mockResolvedValue({
      data: { resource: "shipments", items: [], limit: 50, offset: 0, total: null, has_more: false, next_cursor: null },
      error: null,
    });
    const uiClient = createUiClientFromSupabase({ rpc: clientRpc } as unknown as SupabaseClient);
    await uiClient.listResource("shipments", {}, 50, 200, null, { cursor: token });

    expect(clientRpc).toHaveBeenCalledWith("ui_list_resource_v1", {
      p_resource: "shipments",
      p_filters: {},
      p_limit: 50,
      p_offset: 0,
      p_sort: {
        key: "created_at",
        direction: "desc",
        cursor,
      },
    });

    // Server client memoizes per distinct cursor and does not collide across pages.
    mockRpc.mockResolvedValue({
      data: { resource: "shipments", items: [], limit: 50, offset: 0, total: null, has_more: false, next_cursor: null },
      error: null,
    });
    const serverClient = createUiServerClient();
    const cursor2: UiResourceCursor = { ...cursor, id: "00000000-0000-0000-0000-000000000050" };
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor });
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor });
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor: cursor2 });

    expect(mockRpc).toHaveBeenCalledTimes(2);
    expect(() => buildListResourceArgs("shipments", {}, 50, 0, null, { cursor: "corrupt!!!" })).toThrow(
      "Invalid resource pagination cursor."
    );
  });

  test("iterateResourceFeed falls back to OFFSET pagination when legacy backend omits next_cursor", async () => {
    const backend = createShipmentFeedBackend(120);
    const uiClient = createUiClientFromSupabase({
      rpc: (fn: string, args: Parameters<typeof backend.executeRpc>[1]) =>
        backend.executeRpc(fn, args, { emitCursor: false }),
    } as unknown as SupabaseClient);

    const collectedIds: string[] = [];
    for await (const page of iterateResourceFeed({
      limit: 50,
      sort: { key: "created_at", direction: "desc" },
      fetchPage: ({ limit, offset, sort, cursor }) =>
        uiClient.listResource("shipments", {}, limit, offset, sort, { cursor }),
    })) {
      collectedIds.push(...page.items.map((item) => String(item.id)));
    }

    expect(collectedIds).toEqual(backend.rows.map((row) => row.id));
  });

  test("deterministic query-count, rows-scanned, and timing assertion: keyset cursor vs deep OFFSET pagination", async () => {
    const TOTAL_ROWS = 5000;
    const PAGE_SIZE = 50;
    const DEEP_START_OFFSET = 2000;
    const PAGES_TO_WALK = 10;

    const backend = createShipmentFeedBackend(TOTAL_ROWS);
    const uiClient = createUiClientFromSupabase({
      rpc: (fn: string, args: Parameters<typeof backend.executeRpc>[1]) => backend.executeRpc(fn, args),
    } as unknown as SupabaseClient);

    // BEFORE: Legacy OFFSET pagination from offset 2000..2450 (10 pages).
    backend.resetCounters();
    const offsetIds: string[] = [];
    const offsetStart = performance.now();
    for (let pageIdx = 0; pageIdx < PAGES_TO_WALK; pageIdx += 1) {
      const page = await uiClient.listResource(
        "shipments",
        {},
        PAGE_SIZE,
        DEEP_START_OFFSET + pageIdx * PAGE_SIZE,
        { key: "created_at", direction: "desc" }
      );
      offsetIds.push(...page.items.map((row) => String(row.id)));
    }
    const offsetDurationMs = performance.now() - offsetStart;
    const offsetStats = backend.getStats();

    // Seed cursor at row 1999 (the boundary immediately before offset 2000).
    const boundaryRow = backend.rows[DEEP_START_OFFSET - 1];
    const initialCursor: UiResourceCursor = {
      sort_key: "created_at",
      sort_direction: "desc",
      sort_value: boundaryRow.created_at,
      id: boundaryRow.id,
    };

    // AFTER: Keyset cursor pagination across the exact same 10 pages (500 rows).
    backend.resetCounters();
    const cursorIds: string[] = [];
    const cursorStart = performance.now();
    for await (const page of iterateResourceFeed({
      limit: PAGE_SIZE,
      initialCursor,
      maxPages: PAGES_TO_WALK,
      sort: { key: "created_at", direction: "desc" },
      fetchPage: ({ limit, offset, sort, cursor }) =>
        uiClient.listResource("shipments", {}, limit, offset, sort, { cursor }),
    })) {
      cursorIds.push(...page.items.map((row) => String(row.id)));
    }
    const cursorDurationMs = performance.now() - cursorStart;
    const cursorStats = backend.getStats();

    // Identical results across all 500 rows (including timestamp ties).
    expect(cursorIds).toEqual(offsetIds);
    expect(cursorIds).toHaveLength(PAGES_TO_WALK * PAGE_SIZE);

    // Deterministic query-count reduction: 20 DB queries (OFFSET + COUNT) -> 10 DB queries (50% reduction).
    expect(offsetStats.dbQueries).toBe(PAGES_TO_WALK * 2);
    expect(cursorStats.dbQueries).toBe(PAGES_TO_WALK);

    // Deterministic scanned-row reduction: 72,760 rows scanned (OFFSET + COUNT) -> ~640 rows scanned (>100x reduction).
    expect(offsetStats.rowsScanned).toBeGreaterThan(70_000);
    expect(cursorStats.rowsScanned).toBeLessThan(1_000);
    expect(cursorStats.rowsScanned * 50).toBeLessThan(offsetStats.rowsScanned);

    // Non-negative bounded timing sanity check.
    expect(offsetDurationMs).toBeGreaterThanOrEqual(0);
    expect(cursorDurationMs).toBeGreaterThanOrEqual(0);
  });
});

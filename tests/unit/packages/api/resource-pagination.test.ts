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
import {
  buildListResourceArgs,
  decodeResourceCursor,
  encodeResourceCursor,
  iterateResourceFeed,
  normalizeResourceCursor,
  type UiResourceCursor,
} from "../../../../packages/api/src/pagination";
import type { UiResourceList } from "../../../../packages/api/src/index";
import { createUiClientFromSupabase } from "../../../../packages/api/src/ui-client";
import { createUiServerClient } from "../../../../packages/api/src/server";

type FeedRow = {
  id: string;
  created_at: string | null;
  copy?: number;
};

describe("resource feed keyset cursor pagination", () => {
  beforeEach(() => {
    mockRpc.mockReset();
  });

  test("encodeResourceCursor / decodeResourceCursor round-trips valid cursors and rejects malformed tokens", () => {
    const cursor: UiResourceCursor = {
      sort_key: "created_at",
      sort_direction: "desc",
      sort_value: "2026-12-27T12:00:00.000Z",
      id: "00000000-0000-0000-0000-000000000042",
    };

    const token = encodeResourceCursor(cursor);
    expect(decodeResourceCursor(token)).toEqual(cursor);

    // Supports explicit null, numeric, boolean, and asc cursors.
    const nullCursor: UiResourceCursor = { ...cursor, sort_direction: "asc", sort_value: null };
    const numCursor: UiResourceCursor = { ...cursor, sort_key: "priority", sort_value: 42 };
    const boolCursor: UiResourceCursor = { ...cursor, sort_key: "is_active", sort_value: true };
    expect(decodeResourceCursor(encodeResourceCursor(nullCursor))).toEqual(nullCursor);
    expect(decodeResourceCursor(encodeResourceCursor(numCursor))).toEqual(numCursor);
    expect(decodeResourceCursor(encodeResourceCursor(boolCursor))).toEqual(boolCursor);

    // Rejects tampered, non-canonical, malformed, or incomplete tokens.
    expect(decodeResourceCursor("")).toBeNull();
    expect(decodeResourceCursor("   ")).toBeNull();
    expect(decodeResourceCursor("a")).toBeNull();
    expect(decodeResourceCursor("not!valid!base64")).toBeNull();
    expect(decodeResourceCursor(Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url"))).toBeNull();

    // Rejects missing sort_value (must fail closed instead of defaulting to null).
    expect(
      decodeResourceCursor(
        Buffer.from(
          JSON.stringify({ sort_key: "created_at", sort_direction: "desc", id: "1" })
        ).toString("base64url")
      )
    ).toBeNull();

    // Rejects non-scalar sort_value, extra keys, bad direction, or missing id.
    const invalidPayloads = [
      { sort_key: "created_at", sort_direction: "sideways", sort_value: null, id: "1" },
      { sort_key: "created_at", sort_direction: "desc", sort_value: null },
      { sort_key: "created_at", sort_direction: "desc", sort_value: { nested: true }, id: "1" },
      { sort_key: "created_at", sort_direction: "desc", sort_value: [1, 2], id: "1" },
      { sort_key: "created_at", sort_direction: "desc", sort_value: null, id: "1", extra: true },
      null,
      [],
      "raw-string",
    ];
    for (const payload of invalidPayloads) {
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
      expect(decodeResourceCursor(encoded)).toBeNull();
    }
  });

  test("preserves JSON scalar quoting and high-precision numeric cursor strings", () => {
    const jsonCursor: UiResourceCursor = {
      sort_key: "metadata",
      sort_direction: "asc",
      sort_value: "alpha",
      id: "row-1",
    };
    expect(decodeResourceCursor(encodeResourceCursor(jsonCursor))).toEqual(jsonCursor);

    const exactNumeric = "9007199254740993126.12345678901234567890";
    const numericCursor: UiResourceCursor = {
      sort_key: "amount",
      sort_direction: "desc",
      sort_value: exactNumeric,
      id: "row-2",
    };
    expect(decodeResourceCursor(encodeResourceCursor(numericCursor))).toEqual(numericCursor);

    const legacyUnsafeToken = Buffer.from(
      JSON.stringify({
        sort_key: "amount",
        sort_direction: "desc",
        sort_value: 9007199254740993,
        id: "row-3",
      }).replace("9007199254740992", "9007199254740993")
    ).toString("base64url");
    expect(decodeResourceCursor(legacyUnsafeToken)?.sort_value).toBe("9007199254740993");

    // JSONB JSON null and high-precision JSON/JSONB numbers remain explicit
    // cursor scalars when a caller receives or stores a legacy token.
    const jsonNullCursor: UiResourceCursor = {
      sort_key: "metadata",
      sort_direction: "asc",
      sort_value: null,
      id: "row-null",
    };
    const jsonbExactNumericCursor: UiResourceCursor = {
      sort_key: "metadata",
      sort_direction: "asc",
      sort_value: "9007199254740993126.12345678901234567890",
      id: "row-number",
    };
    expect(decodeResourceCursor(encodeResourceCursor(jsonNullCursor))).toEqual(jsonNullCursor);
    expect(decodeResourceCursor(encodeResourceCursor(jsonbExactNumericCursor))).toEqual(
      jsonbExactNumericCursor
    );
  });

  test("normalizeResourceCursor fails closed on empty strings, missing sort_value, and non-finite numbers", () => {
    expect(normalizeResourceCursor(null)).toBeNull();
    expect(normalizeResourceCursor(undefined)).toBeNull();

    expect(() => normalizeResourceCursor("")).toThrow("Invalid resource pagination cursor.");
    expect(() => normalizeResourceCursor("   ")).toThrow("Invalid resource pagination cursor.");
    expect(() => normalizeResourceCursor("corrupt!!!")).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "created_at",
        sort_direction: "desc",
        id: "1",
      } as unknown as UiResourceCursor)
    ).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "created_at",
        sort_direction: "desc",
        sort_value: undefined,
        id: "1",
      } as unknown as UiResourceCursor)
    ).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "created_at",
        sort_direction: "desc",
        sort_value: Number.NaN,
        id: "1",
      })
    ).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "big_value",
        sort_direction: "desc",
        sort_value: 9007199254740992,
        id: "1",
      })
    ).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "precise_value",
        sort_direction: "desc",
        sort_value: 123456789012345.67,
        id: "1",
      })
    ).toThrow("Invalid resource pagination cursor.");
    expect(() =>
      normalizeResourceCursor({
        sort_key: "created_at",
        sort_direction: "desc",
        sort_value: null,
        id: "1",
        extra: "nope",
      } as unknown as UiResourceCursor)
    ).toThrow("Invalid resource pagination cursor.");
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

  test("forwards validated cursor in p_sort, resets p_offset to 0, isolates server memoization, and rejects conflicts", async () => {
    const cursor: UiResourceCursor = {
      sort_key: "created_at",
      sort_direction: "desc",
      sort_value: "2026-12-27T11:00:00.000Z",
      id: "00000000-0000-0000-0000-000000000100",
    };
    const token = encodeResourceCursor(cursor);

    const clientRpc = jest.fn().mockResolvedValue({
      data: {
        resource: "shipments",
        items: [],
        limit: 50,
        offset: 0,
        total: null,
        has_more: false,
        next_cursor: null,
      },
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

    // Clearing cursor via options: { cursor: null } strips an inherited sort.cursor.
    expect(
      buildListResourceArgs(
        "shipments",
        {},
        50,
        10,
        { key: "created_at", direction: "desc", cursor },
        { cursor: null }
      )
    ).toEqual({
      p_resource: "shipments",
      p_filters: {},
      p_limit: 50,
      p_offset: 10,
      p_sort: { key: "created_at", direction: "desc" },
    });

    // Rejects mismatched sort key/direction and group_key + cursor fail-closed.
    expect(() =>
      buildListResourceArgs("shipments", {}, 50, 0, { key: "status", direction: "desc" }, { cursor })
    ).toThrow("Cursor sort_key does not match sort.key.");
    expect(() =>
      buildListResourceArgs("shipments", {}, 50, 0, { key: "created_at", direction: "asc" }, { cursor })
    ).toThrow("Cursor sort_direction does not match sort.direction.");
    expect(() =>
      buildListResourceArgs(
        "shipments",
        {},
        50,
        0,
        { key: "created_at", direction: "desc", group_key: "status" },
        { cursor }
      )
    ).toThrow("Cursor pagination is not supported with group_key.");
    expect(() =>
      buildListResourceArgs("shipments", {}, 50, 0, null, { cursor: "corrupt!!!" })
    ).toThrow("Invalid resource pagination cursor.");

    // Server client memoizes per distinct cursor and does not collide across pages.
    mockRpc.mockResolvedValue({
      data: {
        resource: "shipments",
        items: [],
        limit: 50,
        offset: 0,
        total: null,
        has_more: false,
        next_cursor: null,
      },
      error: null,
    });
    const serverClient = createUiServerClient();
    const cursor2: UiResourceCursor = { ...cursor, id: "00000000-0000-0000-0000-000000000050" };
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor });
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor });
    await serverClient.listResource("shipments", {}, 50, 0, null, { cursor: cursor2 });

    expect(mockRpc).toHaveBeenCalledTimes(2);
  });

  describe.each(["server", "browser"])("%s audit change reads", (runtime) => {
    const client = () => runtime === "server"
      ? createUiServerClient()
      : createUiClientFromSupabase({ rpc: mockRpc } as unknown as SupabaseClient);
    const resource = "audit_table_changes";
    const filters = {
      type: "group", id: "root", op: "and", rules: [
        { type: "rule", id: "table", key: "table_name", op: "eq", value: "shipments" },
        { type: "group", id: "operations", op: "or", rules: [
          { type: "rule", id: "create", key: "op", op: "eq", value: "INSERT" },
          { type: "rule", id: "edit", key: "op", op: "eq", value: "UPDATE" },
        ] },
      ],
    };

    test("forwards the full tree, returned cursor, metrics and detail without a caller-selected resource", async () => {
      const ui = client();
      const cursor: UiResourceCursor = {
        sort_key: "created_at", sort_direction: "desc", sort_value: "2026-12-01T00:00:00Z",
        id: "00000000-0000-0000-0000-000000000002",
      };
      mockRpc.mockResolvedValueOnce({ data: { items: [{ id: cursor.id }], next_cursor: cursor, has_more: true } })
        .mockResolvedValueOnce({ data: { items: [{ id: "older" }], has_more: false } })
        .mockResolvedValueOnce({ data: { total: 2 } })
        .mockResolvedValueOnce({ data: { id: cursor.id } });
      const page = await ui.listResource(resource, filters, 1);
      const next = await ui.listResource(resource, filters, 1, 99, null, { cursor: page.next_cursor });
      expect(next.items).toEqual([{ id: "older" }]);
      await expect(ui.resourceMetrics(resource, filters)).resolves.toEqual({ total: 2 });
      await expect(ui.getResource(resource, cursor.id)).resolves.toEqual({ id: cursor.id });
      const args = { p_filters: filters, p_limit: 1, p_offset: 0 };
      expect(mockRpc.mock.calls).toEqual([
        ["ui_list_audit_changes_v1", { ...args, p_sort: null }],
        ["ui_list_audit_changes_v1", { ...args, p_sort: { key: "created_at", direction: "desc", cursor } }],
        ["ui_audit_change_metrics_v1", { p_filters: filters, p_columns: null }],
        ["ui_get_audit_change_v1", { p_id: cursor.id }],
      ]);
    });

    test("a refusal never falls back to another reader", async () => {
      const ui = client();
      const error = { code: "42501", message: "audit_changes_read_denied" };
      mockRpc.mockResolvedValue({ error, data: null });
      await expect(ui.listResource(resource)).rejects.toMatchObject(error);
      await expect(ui.resourceMetrics(resource)).rejects.toMatchObject(error);
      await expect(ui.getResource(resource, "unknown")).rejects.toMatchObject(error);
      expect(mockRpc.mock.calls.map(([fn]) => fn)).toEqual([
        "ui_list_audit_changes_v1", "ui_audit_change_metrics_v1", "ui_get_audit_change_v1",
      ]);
    });
  });

  test("iterateResourceFeed walks cursor pages and skips offset on continuation pages", async () => {
    const pages: UiResourceList[] = [
      {
        resource: "shipments",
        items: [
          { id: "id-3", created_at: "2026-12-27T12:00:00Z" },
          { id: "id-2", created_at: "2026-12-27T11:00:00Z" },
        ],
        limit: 2,
        offset: 0,
        total: 3,
        total_strategy: "exact",
        has_more: true,
        next_cursor: {
          sort_key: "created_at",
          sort_direction: "desc",
          sort_value: "2026-12-27T11:00:00Z",
          id: "id-2",
        },
      },
      {
        resource: "shipments",
        items: [{ id: "id-1", created_at: "2026-12-27T10:00:00Z" }],
        limit: 2,
        offset: 0,
        total: null,
        total_strategy: "cursor",
        has_more: false,
        next_cursor: null,
      },
    ];

    const calls: Array<{ limit: number; offset: number; cursor: UiResourceCursor | null | undefined }> = [];
    const collectedIds: string[] = [];
    for await (const page of iterateResourceFeed({
      limit: 2,
      sort: { key: "created_at", direction: "desc" },
      fetchPage: async ({ limit, offset, cursor }) => {
        calls.push({ limit, offset, cursor });
        return pages[calls.length - 1];
      },
    })) {
      collectedIds.push(...page.items.map((item) => String(item.id)));
    }

    expect(collectedIds).toEqual(["id-3", "id-2", "id-1"]);
    expect(calls).toEqual([
      { limit: 2, offset: 0, cursor: null },
      {
        limit: 2,
        offset: 0,
        cursor: {
          sort_key: "created_at",
          sort_direction: "desc",
          sort_value: "2026-12-27T11:00:00Z",
          id: "id-2",
        },
      },
    ]);
  });

  test("iterateResourceFeed falls back to OFFSET pagination when legacy backend omits next_cursor or declines cursor for repeated ids", async () => {
    // Rows with repeated id across a page boundary: backend declines to emit next_cursor when ids repeat.
    const rows: FeedRow[] = [
      { id: "id-1", created_at: "2026-12-27T10:00:00Z", copy: 1 },
      { id: "id-2", created_at: "2026-12-27T11:00:00Z", copy: 1 },
      { id: "id-2", created_at: "2026-12-27T11:00:00Z", copy: 2 },
      { id: "id-3", created_at: "2026-12-27T12:00:00Z", copy: 1 },
    ];

    const seenKeys: string[] = [];
    for await (const page of iterateResourceFeed({
      limit: 1,
      sort: { key: "created_at", direction: "asc" },
      fetchPage: async ({ limit, offset, cursor }) => {
        const start = cursor
          ? rows.findIndex(
              (row) =>
                (row.created_at ?? "") > String(cursor.sort_value ?? "") ||
                ((row.created_at ?? "") === String(cursor.sort_value ?? "") && row.id > cursor.id)
            )
          : offset;
        const window = start >= 0 ? rows.slice(start, start + limit + 1) : [];
        const hasMore = window.length > limit;
        const hasRepeatedId = new Set(window.map((r) => r.id)).size !== window.length;
        const items = hasMore ? window.slice(0, limit) : window;
        const last = items[items.length - 1];
        return {
          resource: "repeated_id_view",
          items,
          limit,
          offset: cursor ? 0 : offset,
          total: cursor ? null : rows.length,
          has_more: hasMore,
          next_cursor:
            hasMore && !hasRepeatedId && last
              ? {
                  sort_key: "created_at",
                  sort_direction: "asc",
                  sort_value: last.created_at,
                  id: last.id,
                }
              : null,
        };
      },
    })) {
      seenKeys.push(...page.items.map((item) => `${item.id}:${item.copy}`));
    }

    expect(seenKeys).toEqual(["id-1:1", "id-2:1", "id-2:2", "id-3:1"]);

    // Legacy backend omitting has_more and next_cursor completely.
    const legacyIds: string[] = [];
    for await (const page of iterateResourceFeed({
      limit: 2,
      fetchPage: async ({ limit, offset }) => ({
        resource: "legacy_feed",
        items: rows.slice(offset, offset + limit),
        limit,
        offset,
        total: rows.length,
      }),
    })) {
      legacyIds.push(...page.items.map((item) => `${item.id}:${item.copy}`));
    }
    expect(legacyIds).toEqual(["id-1:1", "id-2:1", "id-2:2", "id-3:1"]);
  });

  test("iterateResourceFeed uses OFFSET fallback when JSONB cursor continuation is declined", async () => {
    const rows = [
      { id: "json-null", scalar_jsonb: null },
      { id: "json-number", scalar_jsonb: "9007199254740993126.12345678901234567890" },
      { id: "json-string", scalar_jsonb: "alpha" },
    ];
    const calls: Array<{ offset: number; cursor: UiResourceCursor | null | undefined }> = [];
    const ids: string[] = [];

    for await (const page of iterateResourceFeed({
      limit: 2,
      sort: { key: "scalar_jsonb", direction: "asc" },
      fetchPage: async ({ limit, offset, cursor }) => {
        calls.push({ offset, cursor });
        const items = rows.slice(offset, offset + limit);
        return {
          resource: "jsonb_feed",
          items,
          limit,
          offset,
          total: cursor ? null : rows.length,
          total_strategy: cursor ? "cursor" : "exact",
          has_more: offset + items.length < rows.length,
          next_cursor: null,
        };
      },
    })) {
      ids.push(...page.items.map((item) => String(item.id)));
    }

    expect(ids).toEqual(["json-null", "json-number", "json-string"]);
    expect(calls.map(({ offset, cursor }) => [offset, cursor])).toEqual([
      [0, null],
      [2, null],
    ]);
  });

  test("iterateResourceFeed fails closed on malformed next_cursor or missing next_cursor on cursor-seeded feeds", async () => {
    await expect(async () => {
      const iter = iterateResourceFeed({
        limit: 2,
        fetchPage: async () => ({
          resource: "shipments",
          items: [{ id: "id-1" }],
          limit: 2,
          offset: 0,
          has_more: true,
          next_cursor: { sort_key: "created_at", sort_direction: "desc", id: "id-1" } as unknown as UiResourceCursor,
        }),
      });
      await iter.next();
      await iter.next();
    }).rejects.toThrow("Invalid resource pagination cursor.");

    await expect(async () => {
      const iter = iterateResourceFeed({
        limit: 2,
        initialCursor: {
          sort_key: "created_at",
          sort_direction: "desc",
          sort_value: "2026-12-27T12:00:00Z",
          id: "id-10",
        },
        fetchPage: async () => ({
          resource: "shipments",
          items: [{ id: "id-9" }],
          limit: 2,
          offset: 0,
          has_more: true,
          next_cursor: null,
        }),
      });
      await iter.next();
      await iter.next();
    }).rejects.toThrow("Cannot continue cursor-seeded feed without next_cursor.");
  });
});

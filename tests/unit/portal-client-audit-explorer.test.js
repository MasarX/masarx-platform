const fs = require("node:fs");
const { toCsvRow } = require("@masarx/ui/csv");

const migration =
  "supabase/migrations/20261230102114_portal_client_audit_explorer_v1.sql";
const page = "apps/portal/app/audit/_parts/audit-explorer.tsx";

test("client audit contract is server scoped and records exports", () => {
  const sql = fs.readFileSync(migration, "utf8");
  expect(sql).toMatch(/current_user_client_id\(\)/);
  expect(sql).toMatch(/public\.portal_audit_client_id_v1\(e\) = p_client/);
  expect(sql).toMatch(/audit\.client_exported/);
  expect(sql).toMatch(/client_audit\.read/);
  expect(sql).toMatch(/correlation_id/);
  expect(sql).toMatch(/u\.access_scope_id = p_client/);
  expect(sql).toMatch(/metadata->>'scope_type' = 'client'/);
  expect(sql).toMatch(/portal\/audit/);
});

test("Portal explorer presents bilingual-ready filters, diff and both exports", () => {
  const source = fs.readFileSync(page, "utf8");
  expect(source).toContain('t("changes")');
  expect(source).toContain("csv");
  expect(source).toContain("jsonl");
  expect(source).toContain("correlation_id");
});

const mockRpc = jest.fn();
jest.mock("@masarx/auth/server", () => ({
  createServerClient: () => ({ rpc: mockRpc }),
}));
const { POST, GET } = require("../../apps/portal/app/api/audit/export/route");
const id = "abcdafff-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const row = { action: " =1+2", reason: "@SUM(1,2)", changes: { name: "a" } };
const queued = { id, status: "queued" };
const endpoint = "https://example.test/api/audit/export";
async function download() {
  const response = await GET({ nextUrl: new URL(endpoint + "?id=" + id) });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}
async function enqueue(format) {
  const response = await POST(
    new Request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        format,
        filters: { q: " sent ", client_id: "other", before_id: "ignored" },
      }),
    }),
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}

test.each(["csv", "jsonl"])(
  "%s queues only applied filters, then fetches just that job",
  async (format) => {
    const content =
      format === "csv"
        ? `\ufeffcategory,action,reason\r\n${toCsvRow(["fixture", row.action, row.reason])}`
        : JSON.stringify(row);
    mockRpc
      .mockResolvedValueOnce({ data: { ...queued, content: "private" } })
      .mockResolvedValueOnce({ data: { id, status: "running" } })
      .mockResolvedValueOnce({
        data: {
          id,
          status: "ready",
          format,
          content,
          checksum_sha256: "a".repeat(64),
        },
      });
    const response = await enqueue(format);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(queued);
    expect(mockRpc).toHaveBeenLastCalledWith(
      "ui_create_portal_audit_export_v1",
      {
        p_format: format,
        p_filters: { q: "sent" },
      },
    );
    expect((await download()).status).toBe(202);
    const file = await download();
    expect(mockRpc).toHaveBeenLastCalledWith("ui_get_portal_audit_export_v1", {
      p_id: id,
    });
    expect(file.headers.get("content-disposition")).toContain(
      "audit." + format,
    );
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes).toEqual(Buffer.from(content));
    if (format === "csv")
      expect(bytes.toString()).toContain(`fixture,' =1+2,"'@SUM(1,2)"`);
  },
);

test.each([
  [{ status: "failed", error_code: "export_row_limit" }, 422],
  [{ status: "expired" }, 410],
  [{ status: "failed", error_code: "access_revoked" }, 403],
  [{ status: "failed", error_code: "signing_unavailable" }, 500],
  [{ status: "ready", format: "csv" }, 500],
  [{ rows: [row], truncated: true }, 500],
  [{ id: "other", status: "queued" }, 500],
])("refuses partial, expired or malformed files %j", async (data, status) => {
  mockRpc.mockResolvedValueOnce({ data: { id, content: "private", ...data } });
  const response = await download();
  expect(response.status).toBe(status);
  expect(response.headers.has("content-disposition")).toBe(false);
  expect(await response.text()).not.toContain("private");
});

test.each(["csv", "jsonl"])(
  "legacy %s GET cannot bypass the queue",
  async (format) => {
    mockRpc.mockClear();
    const nextUrl = new URL(
      endpoint + "?format=" + format + "&q=sent&client_id=other",
    );
    const response = await GET({ nextUrl });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("content-disposition")).toBe(false);
    expect(mockRpc).not.toHaveBeenCalled();
  },
);

test.each([
  ["enqueue", () => enqueue("csv")],
  ["retrieve", download],
])("%s keeps transport failures private and uncached", async (_, request) => {
  mockRpc.mockRejectedValueOnce(new Error("private transport details"));
  const response = await request();
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "exportFailed" });
});

test("invalid inputs never reach SQL and access errors stay private", async () => {
  mockRpc.mockClear();
  expect((await enqueue("zip")).status).toBe(400);
  expect((await GET({ nextUrl: new URL(endpoint) })).status).toBe(400);
  expect(mockRpc).not.toHaveBeenCalled();
  mockRpc.mockResolvedValueOnce({
    error: { code: "42501", message: "secret" },
  });
  const denied = await download();
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("secret");
});

jest.mock("../../apps/portal/app/_kit/portal-page", () => ({
  portalPage: (render) => (searchParams) => render({}, { searchParams }),
}));
jest.mock("../../apps/portal/app/audit/_parts/audit-explorer", () => ({
  AuditExplorer: () => null,
}));
const renderPage = require("../../apps/portal/app/audit/page").default;
test("paging sends the exact timestamp and ID, preserving only allowed filters", async () => {
  const filters = { q: "A&B", action: "delivery.created" };
  const cursor = {
    created_at: "2026-12-30T20:15:00.123456+03:00",
    id: "abcdafff-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  };
  mockRpc
    .mockResolvedValue({ data: {} })
    .mockResolvedValueOnce({ data: { rows: [row], next_cursor: cursor } });
  const first = await renderPage({ ...filters, client_id: "other" });
  const query = new URL(first.props.nextHref, "https://example.test")
    .searchParams;
  const next = await renderPage(Object.fromEntries(query));
  expect(mockRpc).toHaveBeenCalledWith("ui_portal_client_audit_v1", {
    p_filters: filters,
    p_limit: 100,
    p_cursor: cursor,
  });
  expect(next.props.nextHref).toBeNull();
});

test("a malformed cursor never reaches SQL and a database error stays private", async () => {
  mockRpc
    .mockClear()
    .mockResolvedValue({ data: {}, error: { message: "secret" } });
  const result = await renderPage({
    before_at: "yesterday",
    before_id: "invalid",
  });
  expect(mockRpc.mock.calls[0][1].p_cursor).toBeNull();
  expect(result.props.error).toBe(true);
  expect(JSON.stringify(result.props)).not.toContain("secret");
});

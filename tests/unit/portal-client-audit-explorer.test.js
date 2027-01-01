const fs = require("node:fs");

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
const { GET } = require("../../apps/portal/app/api/audit/export/route");
const row = { action: " =1+2", reason: "@SUM(1,2)", changes: { name: "a" } };
async function download(format, data, error = null) {
  mockRpc.mockResolvedValueOnce({ data, error });
  const response = await GET({
    nextUrl: new URL(
      `https://example.test/api/audit/export?format=${format}&q=sent&client_id=other&before_id=ignored`,
    ),
  });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}

test.each(["csv", "jsonl"])("%s refuses partial files", async (format) => {
  const response = await download(format, { rows: [row], truncated: true });
  expect(response.status).toBe(422);
  expect(response.headers.has("content-disposition")).toBe(false);
  expect(await response.json()).toEqual({ error: "narrowFilters" });
});

test("export errors hide database details and missing completeness fails closed", async () => {
  const denied = await download("csv", null, {
    code: "42501",
    message: "secret",
  });
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("secret");
  expect((await download("csv", { rows: [] })).status).toBe(500);
});

test("complete exports neutralize formulas only in CSV and omit scope and paging parameters", async () => {
  const data = { rows: [row], truncated: false };
  const csv = await download("csv", data);
  expect(csv.headers.get("content-disposition")).toContain("audit.csv");
  expect((await csv.text()).split("\n")[1]).toBe(
    `,' =1+2,,,,,"'@SUM(1,2)",,"{""name"":""a""}"`,
  );
  const jsonl = await download("jsonl", data);
  expect(jsonl.headers.get("content-disposition")).toContain("audit.jsonl");
  expect(await jsonl.text()).toBe(JSON.stringify(row) + "\n");
  expect(mockRpc).toHaveBeenLastCalledWith("ui_export_portal_client_audit_v1", {
    p_filters: { q: "sent" },
  });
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

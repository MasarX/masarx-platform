import { screen } from "@testing-library/react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createUiServerClient } from "@masarx/api/server";
import { createUiClientFromSupabase } from "../../packages/api/src/ui-client";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import { encodeFilterTree, type FilterGroup } from "../../packages/ui/src/resource-query";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn(() => ({})) }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/console/security/audit-logs",
  useParams: () => ({}),
}));

const resource = {
  key: "audit_table_changes", id_column: "id", capability_read: "audit_log.read",
  label: "Audit table changes", label_ar: "سجل تغييرات الجداول",
  read_scope_types: ["tenant", "platform"], scope_columns: { tenant: "organization_id" },
  columns: [{ key: "id" }, { key: "table_name" }, { key: "op" }],
  filters: [{ key: "table_name", op: "eq" }, { key: "op", op: "eq" }],
};
const filters: FilterGroup = {
  id: "root", type: "group", op: "and", rules: [
    { id: "table", type: "rule", key: "table_name", op: "eq", value: "shipments" },
    { id: "edits", type: "group", op: "or", rules: [
      { id: "insert", type: "rule", key: "op", op: "eq", value: "INSERT" },
      { id: "update", type: "rule", key: "op", op: "eq", value: "UPDATE" },
    ] },
  ],
};
const row = { id: "change-1", table_name: "shipments", op: "UPDATE" };

async function auditPage(scope: string, rpc: jest.Mock) {
  const api = createUiClientFromSupabase({ rpc } as unknown as SupabaseClient);
  (createUiServerClient as jest.Mock).mockReturnValue({
    readRegistry: async () => ({ resources: [resource] }),
    me: async () => ({
      org: { id: "org-1" }, access_scope: { scope_type: scope, scope_id: "org-1" },
      capabilities: ["audit_log.read"],
    }),
    settingsPreview: async () => ({ value: {} }),
    filterOperators: async () => ({ operators: [] }),
    tableViews: async () => ({ views: [] }),
    commandRegistry: async () => ({ commands: [] }),
    relatedResources: async () => [],
    listResource: api.listResource, getResource: api.getResource, resourceMetrics: api.resourceMetrics,
  });
  return ResourcePage({
    appKey: "console", appBasePath: "/console", resourceKey: resource.key,
    testIdPrefix: "console-audit-logs", baseHref: "/console/security/audit-logs",
    searchParams: { id: row.id, filters: encodeFilterTree(filters) },
  });
}

test.each(["en", "ar"])("audit changes keep nested filters and localized detail direction in %s", async (locale) => {
  const previous = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    const rpc = jest.fn().mockResolvedValueOnce({ data: { items: [row], total: 1, limit: 25, offset: 0 } })
      .mockResolvedValueOnce({ data: row });
    renderWithIntl(await auditPage("tenant", rpc), locale === "ar" ? { locale, messages: ar } : {});
    expect(rpc).toHaveBeenCalledWith("ui_list_audit_changes_v1", expect.objectContaining({ p_filters: filters }));
    expect(rpc).toHaveBeenCalledWith("ui_get_audit_change_v1", { p_id: row.id });
    expect(screen.getByText(locale === "ar" ? resource.label_ar : resource.label)).toBeVisible();
    expect(screen.getByTestId("console-audit-logs-detail")).toBeVisible();
    const detail = (locale === "ar" ? ar : en).ui.resourcePage.detail;
    expect(screen.getByRole("tab", { name: detail.tabs.details })).toBeVisible();
    expect(screen.getByRole("button", { name: detail.backToList })).toBeVisible();
    expect(screen.getByRole("tablist").closest("[dir]")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previous;
  }
});

test.each(["client", "sender"])("blocks a %s deep link before fetching snapshots", async (scope) => {
  const rpc = jest.fn();
  renderWithIntl(await auditPage(scope, rpc));
  expect(screen.getByTestId("console-audit-logs-blocked")).toBeVisible();
  expect(rpc).not.toHaveBeenCalled();
});

test("an audit refusal cannot expose a detail or a raw database message", async () => {
  const rpc = jest.fn().mockResolvedValue({ error: { code: "42501", message: "audit_changes_read_denied" } });
  renderWithIntl(await auditPage("tenant", rpc));
  expect(screen.getByTestId("console-audit-logs-error")).toBeVisible();
  expect(screen.queryByTestId("console-audit-logs-detail")).toBeNull();
  expect(document.body).not.toHaveTextContent("audit_changes_read_denied");
  expect(rpc).toHaveBeenCalledTimes(1);
});

import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { createServerClient, getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({
  getVerifiedUser: jest.fn(),
  createServerClient: jest.fn(),
}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));

const resources = [
  { key: "shipments", capability_read: "shipments.read" },
  { key: "route_plans", capability_read: "route_plans.read" },
  { key: "route_runs", capability_read: "routes.read" },
  {
    key: "settlement_batches",
    capability_read: "settlements.read",
    filters: [{ key: "status", op: "eq" }],
  },
  {
    key: "cod_entries",
    capability_read: "cod.read",
    filters: [{ key: "needs_reconciliation", op: "eq" }],
  },
  { key: "dispatch_exception_review", capability_read: "tasks.read" },
].map((row) => ({ ...row, relation: row.key }));

async function home(appKey: string, locale: "en" | "ar", searchParams = {}, dispatch = false) {
  const user = {
    id: "viewer",
    user_type: dispatch ? "dispatcher" : "finance_viewer",
  };
  const query = {
    select: () => query,
    order: () => query,
    limit: () => query,
    count: 12,
    data: null,
    error: null,
  };
  const rpc = jest.fn().mockImplementation((name, args) => {
    if (name === "ui_route_plan_delivery_wave_candidates_v1") return query;
    if (name === "ui_list_resource_v1")
      return {
        data:
          args.p_resource === "dispatch_exception_review"
            ? {
                items: Array.from({ length: args.p_limit }, (_, index) => ({
                  id: "REVIEW-" + (args.p_offset + index),
                })),
                total: 52,
              }
            : { items: [{ metadata: { tracking: "SAMPLE-42" } }], total: 1 },
        error: null,
      };
    if (name === "ui_cod_to_reconcile_count_v1") return { data: 1, error: null };
    return { data: { total: 0 }, error: null };
  });
  (createServerClient as jest.Mock).mockReturnValue({ rpc });
  (getVerifiedUser as jest.Mock).mockResolvedValue({ user });
  (createUiServerClient as jest.Mock).mockReturnValue({
    context: async () => ({
      me: {
        user,
        org: { id: "org" },
        timezone: "Asia/Riyadh",
        capabilities: dispatch
          ? ["shipments.read", "route_plans.read", "routes.read", "tasks.read"]
          : ["settlements.read", "cod.read"],
        access_scope: { scope_type: "tenant", scope_id: null },
      },
      navigation: {
        sections: [
          {
            id: "finance",
            label: "Finance",
            items: [
              ["plans", "/console/resources/route_plans"],
              ["routes", "/console/operations/routes"],
              ["pickups", "/console/operations/pickups/requests"],
              ["settlements", "/finance/settlements", "settlements.read"],
              ["cod", "/finance/cod", "cod.read"],
              ["exceptions", "/operate/exceptions"],
            ].map(([id, href, capability]) => ({ id, label: id, href, capability })),
          },
        ],
      },
    }),
    readRegistry: async () => ({ resources }),
    dashboardConfig: async () => ({}),
    dashboardMetrics: async () => ({ metrics: [{ resource: "route_plans", total: 560 }] }),
    commandRegistry: async () => ({ commands: [] }),
    listLookupValues: async () => [],
  });
  const props = {
    appKey,
    appLabel: appKey,
    appBasePath: "/" + appKey,
    testIdPrefix: "home",
    locale,
    messages: { en, ar }[locale],
    searchParams,
  };
  render((await DashboardPage(props)) as ReactElement);
  return rpc;
}

describe.each(["en", "ar"] as const)("filtered work in %s", (locale) => {
  it("counts dispatch queues even when navigation has no resource key", async () => {
    await home("console", locale, {}, true);
    const links = screen.getAllByTestId("home-work-count");
    expect(
      links.map((link) =>
        new URL(link.getAttribute("href")!, "https://example.invalid").searchParams.get("work"),
      ),
    ).toEqual(["unassigned", "exceptions"]);
    expect(links[1]).toHaveTextContent({ en, ar }[locale].ui.dashboard.commandCenter.work.exceptions);
  });

  it.each(["console", "portal"])("opens only the visible locked and COD queues in %s", async (app) => {
    const rpc = await home(app, locale, { work: "exceptions" });
    const tiles = screen.getAllByTestId("home-work-count");
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toHaveTextContent(new Intl.NumberFormat(locale).format(0));
    expect(tiles[1]).toHaveTextContent(new Intl.NumberFormat(locale).format(1));
    expect(tiles[1]).toHaveAttribute("href", expect.stringContaining("?work=cod&"));
    expect(rpc.mock.calls).toEqual([
      [
        "ui_resource_metrics_v1",
        {
          p_resource: "settlement_batches",
          p_filters: { status: "locked" },
          p_columns: [null],
        },
      ],
      ["ui_cod_to_reconcile_count_v1"],
    ]);
  });

  it("paginates open reviews without accepting caller filters", async () => {
    const rpc = await home(
      "console",
      locale,
      {
        work: "exceptions",
        offset: "25",
        filters: { status: "completed" },
      },
      true,
    );
    expect(rpc).toHaveBeenCalledWith(
      "ui_list_resource_v1",
      expect.objectContaining({
        p_resource: "dispatch_exception_review",
        p_filters: {},
        p_offset: 25,
      }),
    );
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    expect(screen.getByText(copy.previous)).toHaveAttribute("href", "?work=exceptions&offset=0");
    expect(screen.getByText(copy.next)).toHaveAttribute("href", "?work=exceptions&offset=50");
  });

  it("opens the same reconciliation subset, with no second count read", async () => {
    const rpc = await home("console", locale, { work: "cod" });
    expect(screen.getByText("SAMPLE-42").tagName).toBe("BDI");
    expect(rpc).toHaveBeenCalledWith(
      "ui_list_resource_v1",
      expect.objectContaining({
        p_resource: "cod_entries",
        p_filters: { needs_reconciliation: true },
        p_offset: 0,
      }),
    );
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});

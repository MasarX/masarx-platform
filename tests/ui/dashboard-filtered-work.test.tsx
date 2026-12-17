import type { ReactElement } from "react";
import { render, screen, within } from "@testing-library/react";
import { createServerClient, getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import { formatAppDateTime } from "../../packages/ui/src/resource-utils";
import roles from "../../config/dev/sweep-roles.json";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({
  getVerifiedUser: jest.fn(),
  createServerClient: jest.fn(),
}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));

const at = "2026-03-01T22:00:00.000Z";
const due = "2026-03-02T00:30:00+00:00";
const runId = "12345678-1234-4123-8123-123456789abc";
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

async function home(
  appKey: string,
  locale: "en" | "ar",
  searchParams = {},
  dispatch = false,
  options: {
    scope?: string;
    capabilities?: string[];
    zone?: string;
    empty?: boolean;
    noPickupPage?: boolean;
    failure?: "denied" | "missing" | "invalid";
  } = {},
) {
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
    if (name === "ui_dispatch_queue_v1") {
      const pickup = args.p_queue === "pickups_due_today";
      if (pickup && options.failure) {
        if (options.failure === "missing") throw new Error("missing ui_dispatch_queue_v1");
        if (options.failure === "invalid") return { data: { total: null, items: [] } };
        return { data: { total: 0, items: [] }, error: { message: "denied shipments.read" } };
      }
      const total = options.empty ? 0 : pickup ? 51 : 1;
      const items = Array.from({ length: Math.min(args.p_limit ?? 0, total - args.p_offset) }, (_, i) => ({
        id: runId,
        tracking_number: pickup ? (i === 1 ? "PICK-" + runId : "PICK-" + (args.p_offset + i)) : null,
        status: pickup ? "assigned" : "planned",
        due_at: due,
      }));
      return { data: { total, items }, error: null };
    }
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
            : { items: [{ metadata: { tracking: "SAMPLE-42" }, collected_at: due }], total: 1 },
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
        timezone: options.zone ?? "Asia/Riyadh",
        capabilities:
          options.capabilities ??
          (dispatch ? [...roles.dispatcher.required, "tasks.read"] : roles.finance_viewer.required),
        access_scope: { scope_type: options.scope ?? "tenant", scope_id: options.scope ? "scope" : null },
      },
      navigation: {
        sections: [
          {
            id: "finance",
            label: "Finance",
            items: [
              ["plans", "/console/resources/route_plans"],
              ["routes", "/console/operations/routes"],
              [
                "pickups",
                options.noPickupPage
                  ? "/console/resources/shipments"
                  : "/console/operations/pickups/requests",
                "shipments.read",
              ],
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

beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-03-03T00:00:00Z") });
});
afterEach(() => {
  jest.useRealTimers();
});

describe.each(["en", "ar"] as const)("filtered work in %s", (locale) => {
  it("counts dispatch queues even when navigation has no resource key", async () => {
    const rpc = await home("console", locale, {}, true);
    const links = screen.getAllByTestId("home-work-count");
    expect(
      links.map((link) =>
        new URL(link.getAttribute("href")!, "https://example.invalid").searchParams.get("work"),
      ),
    ).toEqual(["unassigned", "exceptions", "pickups", "late"]);
    const cutoff = new URLSearchParams(links[0]!.getAttribute("href")!).get("at");
    expect(cutoff).toBeTruthy();
    expect(rpc).toHaveBeenCalledWith("ui_dispatch_queue_v1", {
      p_queue: "pickups_due_today",
      p_as_of: cutoff,
      p_time_zone: "Asia/Riyadh",
    });
    expect(rpc).toHaveBeenCalledWith("ui_dispatch_queue_v1", { p_queue: "late_routes", p_as_of: cutoff });
    for (const link of links.slice(2))
      expect(new URLSearchParams(link.getAttribute("href")!).get("at")).toBe(cutoff);
    expect(links[1]).toHaveTextContent({ en, ar }[locale].ui.dashboard.commandCenter.work.exceptions);
  });

  it("limits the sweep dispatcher to the three queues its permissions allow", async () => {
    await home("console", locale, {}, true, { capabilities: roles.dispatcher.required });
    const links = screen.getAllByTestId("home-work-count");
    expect(links.map((tile) => new URLSearchParams(tile.getAttribute("href")!).get("work"))).toEqual([
      "unassigned",
      "pickups",
      "late",
    ]);
  });

  it("uses the linked cutoff across midnight and shows the requested pickup page", async () => {
    const rpc = await home("console", locale, { work: "pickups", at, offset: "25", timeZone: "UTC" }, true);
    expect(rpc).toHaveBeenCalledWith("ui_dispatch_queue_v1", {
      p_queue: "pickups_due_today",
      p_as_of: at,
      p_time_zone: "Asia/Riyadh",
      p_limit: 25,
      p_offset: 25,
    });
    expect(rpc).toHaveBeenCalledWith("ui_dispatch_queue_v1", { p_queue: "late_routes", p_as_of: at });
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    const list = within(screen.getByRole("region", { name: copy.pickups }));
    expect(list.getAllByRole("listitem")).toHaveLength(25);
    const first = list.getAllByRole("listitem")[0]!;
    expect(first).toHaveTextContent("PICK-25");
    expect(list.queryByText(new RegExp(runId))).toBeNull();
    expect(first).toHaveTextContent(formatAppDateTime(due, locale, "Asia/Riyadh")!);
    const prefix = "?work=pickups&at=" + encodeURIComponent(at) + "&offset=";
    expect(list.getByText(copy.previous)).toHaveAttribute("href", prefix + "0");
    expect(list.getByText(copy.next)).toHaveAttribute("href", prefix + "50");
  });

  it("shows only visible late runs with due time and a short reference", async () => {
    const rpc = await home("console", locale, { work: "late", at }, true);
    expect(rpc).toHaveBeenCalledWith("ui_dispatch_queue_v1", {
      p_queue: "late_routes",
      p_as_of: at,
      p_limit: 25,
      p_offset: 0,
    });
    const list = screen.getByRole("region", {
      name: { en, ar }[locale].ui.dashboard.commandCenter.work.late,
    });
    expect(list).toHaveTextContent("REF-12349ABC");
    expect(list).toHaveTextContent(formatAppDateTime(due, locale, "Asia/Riyadh")!);
    expect(list).not.toHaveTextContent(runId);
  });

  it("distinguishes a confirmed empty pickup list from an unavailable one", async () => {
    await home("console", locale, { work: "pickups", at }, true, { empty: true });
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    expect(screen.getByText(copy.empty)).toBeInTheDocument();
    expect(screen.queryByText(copy.unavailable)).toBeNull();
    expect(screen.getAllByTestId("home-work-count")[2]).toHaveTextContent(
      new Intl.NumberFormat(locale).format(0),
    );
  });

  it.each(["denied", "missing", "invalid"] as const)(
    "treats a pickup read as unavailable (%s)",
    async (failure) => {
      await home("console", locale, { work: "pickups", at }, true, { failure });
      const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
      expect(screen.getByText(copy.unavailable)).toBeInTheDocument();
      expect(screen.queryByText(copy.empty)).toBeNull();
      expect(screen.getAllByTestId("home-work-count")).toHaveLength(3);
      expect(screen.queryByText(/denied shipments\.read|ui_dispatch_queue_v1/)).toBeNull();
      expect(screen.getByRole("region", { name: copy.pickups })).not.toHaveTextContent(/shipments\.read/);
    },
  );

  it.each(["sender", "client", "platform"])("rejects forged dispatch links for %s", async (scope) => {
    const rpc = await home("console", locale, { work: "late", at }, true, { scope });
    expect(rpc.mock.calls.some(([name]) => name === "ui_dispatch_queue_v1")).toBe(false);
  });

  it("does not fall back to the system day when the tenant zone is missing", async () => {
    const rpc = await home("console", locale, { work: "pickups", at }, true, { zone: "" });
    expect(rpc.mock.calls.some(([, args]) => args?.p_queue === "pickups_due_today")).toBe(false);
    expect(
      screen.getByText({ en, ar }[locale].ui.dashboard.commandCenter.work.unavailable),
    ).toBeInTheDocument();
  });

  it("keeps late counts when an invalid zone prevents both day filters", async () => {
    const rpc = await home("console", locale, { work: "late", at }, true, { zone: "Invalid/Zone" });
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    const list = screen.getByRole("region", { name: copy.late });
    expect(list).toHaveTextContent("REF-12349ABC");
    expect(list.querySelector("time")).toBeNull();
    expect(within(list).getByRole("status")).toHaveTextContent(copy.timeUnavailable);
    expect(screen.getAllByTestId("home-work-count")).toHaveLength(2);
    expect(rpc.mock.calls.filter(([name]) => name === "ui_dispatch_queue_v1")).toEqual([
      ["ui_dispatch_queue_v1", { p_queue: "late_routes", p_as_of: at, p_limit: 25, p_offset: 0 }],
    ]);
  });

  it("requires pickup navigation in addition to shipment access", async () => {
    const rpc = await home("console", locale, { work: "pickups" }, true, { noPickupPage: true });
    expect(rpc.mock.calls.some(([, args]) => args?.p_queue === "pickups_due_today")).toBe(false);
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

  it.each([" ", "Invalid/Zone"])("keeps readable rows without a usable zone (%s)", async (zone) => {
    const rpc = await home("console", locale, { work: "cod", timeZone: "UTC" }, false, { zone });
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    const list = screen.getByRole("region", { name: copy.cod });
    expect(list).toHaveTextContent("SAMPLE-42");
    expect(list.querySelector("time")).toBeNull();
    expect(within(list).getByRole("status")).toHaveTextContent(copy.timeUnavailable);
    expect(screen.getAllByTestId("home-work-count")).toHaveLength(2);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("does not use the home organization or URL as a platform tenant lens", async () => {
    const rpc = await home("console", locale, { work: "unassigned", tenant: "other", at }, true, {
      scope: "platform",
    });
    expect(rpc).not.toHaveBeenCalled();
    const copy = { en, ar }[locale].ui.dashboard.commandCenter.work;
    expect(screen.queryByRole("region", { name: copy.unassigned })).toBeNull();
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

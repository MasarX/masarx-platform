import { createUiClientFromSupabase } from "../../packages/api/src/ui-client";

describe("createUiClientFromSupabase dashboardMetrics", () => {
  test("uses the dashboard metrics rpc and normalizes browser resource keys", async () => {
    const payload = {
      metrics: [{ resource: "routes", total: 4 }],
    };
    const client = {
      rpc: jest.fn().mockResolvedValue({
        data: payload,
        error: null,
      }),
    };

    const ui = createUiClientFromSupabase(client as never);

    await expect(
      ui.dashboardMetrics([" routes ", "routes", "", "shipments", "shipments"]),
    ).resolves.toEqual(payload);

    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(client.rpc).toHaveBeenCalledWith("ui_dashboard_metrics_v1", {
      p_resources: ["routes", "shipments"],
    });
  });

  test("loads lookup values through the canonical lookup RPC", async () => {
    const rows = [
      {
        value: "approved",
        label: "Approved",
        description: null,
        sort_order: 10,
        is_default: false,
        metadata: {},
      },
    ];
    const client = {
      rpc: jest.fn().mockResolvedValue({
        data: rows,
        error: null,
      }),
    };

    const ui = createUiClientFromSupabase(client as never);

    await expect(ui.rpc("list_lookup_values_v1", { p_category: "approval_status" })).resolves.toEqual(rows);

    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(client.rpc).toHaveBeenCalledWith("list_lookup_values_v1", {
      p_category: "approval_status",
    });
  });

  test("reads the setting in force for the signed-in organization, or null when none is set", async () => {
    const client = { rpc: jest.fn().mockResolvedValueOnce({ data: [{ value: { iso_code: "AED" } }], error: null }).mockResolvedValue({ data: [], error: null }) };
    const ui = createUiClientFromSupabase(client as never);
    await expect(ui.settingValue("tenant_currency")).resolves.toEqual({ iso_code: "AED" });
    expect(client.rpc).toHaveBeenCalledWith("resolve_console_settings_v1", { p_category: "tenant_currency", p_context: {} });
    await expect(ui.settingValue("tenant_currency")).resolves.toBeNull();
  });
});

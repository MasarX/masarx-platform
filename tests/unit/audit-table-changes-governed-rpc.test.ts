import { createUiClientFromSupabase } from "../../packages/api/src/ui-client";

describe("audit table changes governed reads", () => {
  it("routes list and detail calls through the integrity RPCs", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const client = {
      rpc: jest.fn(async (name: string, args?: Record<string, unknown>) => {
        calls.push([name, args]);
        return { data: name.includes("list") ? { items: [], total: 0 } : null, error: null };
      }),
    } as never;
    const ui = createUiClientFromSupabase(client);

    await ui.listResource("audit_table_changes", { table_name: "shipments" }, 25, 5);
    await ui.getResource("audit_table_changes", "00000000-0000-4000-8000-000000000001");
    await ui.resourceMetrics("audit_table_changes", {}, ["seq"]);

    expect(calls.map(([name]) => name)).toEqual([
      "ui_list_audit_table_changes_v1",
      "ui_get_audit_table_change_v1",
      "ui_audit_table_changes_metrics_v1",
    ]);
    expect(calls[0][1]).toMatchObject({
      p_filters: { table_name: "shipments" },
      p_limit: 25,
      p_offset: 5,
    });
  });

  it("preserves governed routing for ordinary resources", async () => {
    const client = {
      rpc: jest.fn(async () => ({ data: { items: [], total: 0 }, error: null })),
    } as never;
    const ui = createUiClientFromSupabase(client);

    await ui.listResource("shipments", {}, 10, 0);

    expect(client.rpc).toHaveBeenCalledWith("ui_list_resource_v1", expect.any(Object));
  });
});

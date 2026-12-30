import { callRpc } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

describe("FieldOps production RPC trace propagation", () => {
  test("attaches a fresh W3C traceparent and correlation id to the RPC request", async () => {
    const response = Promise.resolve({ data: { accepted: true }, error: null, status: 200 }) as any;
    response.setHeader = jest.fn().mockReturnValue(response);
    const rpc = jest.fn().mockReturnValue(response);
    const apiClient = { rpc };
    const supabase = { schema: jest.fn().mockReturnValue(apiClient) } as any;

    await callRpc({
      supabase,
      schema: "api",
      name: "ingest_fieldops_mobile_telemetry_v1",
      params: { p_events: [] },
    });

    expect(rpc).toHaveBeenCalledWith("ingest_fieldops_mobile_telemetry_v1", { p_events: [] });
    expect(response.setHeader).toHaveBeenCalledTimes(2);
    expect(response.setHeader).toHaveBeenNthCalledWith(
      1,
      "traceparent",
      expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/),
    );
    expect(response.setHeader).toHaveBeenNthCalledWith(
      2,
      "x-correlation-id",
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    );
  });
});

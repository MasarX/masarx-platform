import { callRpc } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

describe("FieldOps production RPC trace propagation", () => {
  test("invokes the Supabase RPC builder and records a fresh W3C trace context", async () => {
    const debug = jest
      .spyOn(console, "debug")
      .mockImplementation(() => undefined);
    try {
      const response = Promise.resolve({
        data: { accepted: true },
        error: null,
        status: 200,
      }) as any;
      const rpc = jest.fn().mockReturnValue(response);
      const apiClient = { rpc };
      const supabase = { schema: jest.fn().mockReturnValue(apiClient) } as any;

      await callRpc({
        supabase,
        schema: "api",
        name: "ingest_fieldops_mobile_telemetry_v1",
        params: { p_events: [] },
      });

      expect(rpc).toHaveBeenCalledWith("ingest_fieldops_mobile_telemetry_v1", {
        p_events: [],
      });
      await expect(response).resolves.toEqual({
        data: { accepted: true },
        error: null,
        status: 200,
      });
      const traceEvent = debug.mock.calls
        .map(([, payload]) =>
          typeof payload === "string" ? JSON.parse(payload) : null,
        )
        .find((event) => event?.step === "rpc.start");
      expect(traceEvent).toEqual(
        expect.objectContaining({
          rpc: "ingest_fieldops_mobile_telemetry_v1",
          correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
          traceparent: expect.stringMatching(
            /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
          ),
        }),
      );
    } finally {
      debug.mockRestore();
    }
  });
});

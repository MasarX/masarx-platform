import { createMobileClient } from "../../../packages/auth/src/mobile";
import { logMobileRequestTrace } from "../../../apps/fieldops/src/mobile-debug";
import { callRpc } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { newMobileV2TraceContext } from "../../../apps/fieldops/src/mobile-v2-trace-context";

test("concurrent RPCs log the W3C context carried by each actual PostgREST request", async () => {
  const debug = jest.spyOn(console, "debug").mockImplementation(() => undefined);
  const transport = jest.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ ok: true }),
  );
  try {
    const supabase = createMobileClient({
      supabaseUrl: "https://telemetry.invalid", supabaseAnonKey: "synthetic",
      storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      getTraceContext: newMobileV2TraceContext, onRequestTrace: logMobileRequestTrace,
    });
    const name = "resolve_fieldops_tasks_v2";
    await Promise.all([1, 2].map(page => callRpc({ supabase, schema: "api", name, params: { page } })));
    expect(transport).toHaveBeenCalledTimes(2);
    const logs = debug.mock.calls.filter(([tag]) => tag === "MV2-RPC").map(([, body]) => JSON.parse(String(body)));
    const ids = transport.mock.calls.map(([url, init]) => {
      expect(String(url)).toBe(`https://telemetry.invalid/rest/v1/rpc/${name}`);
      const headers = new Headers(init?.headers);
      expect(headers.get("content-profile")).toBe("api");
      const correlationId = headers.get("x-correlation-id");
      const traceparent = headers.get("traceparent");
      expect(traceparent).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
      expect(correlationId?.replaceAll("-", "")).toBe(traceparent?.split("-")[1]);
      expect(logs.filter(event => event.correlationId === correlationId)).toMatchObject([
        { step: "rpc.start", rpc: name, traceparent },
        { step: "rpc.end", rpc: name, traceparent, status: 200 },
      ]);
      return correlationId;
    });
    expect(new Set(ids).size).toBe(2);
  } finally {
    transport.mockRestore();
    debug.mockRestore();
  }
});

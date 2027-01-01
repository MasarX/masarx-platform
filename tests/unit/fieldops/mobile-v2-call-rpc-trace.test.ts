import { createMobileClient } from "../../../packages/auth/src/mobile";
import { logMobileRequestTrace } from "../../../apps/fieldops/src/mobile-debug";
import { bindMobileTelemetryScope, flushFieldOpsMobileTelemetryEvents, type MobileTelemetryEvent } from "../../../apps/fieldops/src/mobile-telemetry";
import { callRpc } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { newMobileV2TraceContext } from "../../../apps/fieldops/src/mobile-v2-trace-context";

const owner = { organizationId: "one", userId: "a", device_cohort: "web" };
const switches = [{ ...owner, organizationId: "two" }, { ...owner, userId: "b" }, owner];
test.each(switches)("only current concurrent RPCs report their actual W3C traces after switching to %j", async next => {
  await bindMobileTelemetryScope(owner);
  const onRequestFailure = jest.fn();
  let finish!: (response: Response) => void, started!: () => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const debug = jest.spyOn(console, "debug").mockImplementation(() => undefined);
  const transport = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }))
    .mockImplementationOnce(() => { started(); return pending; });
  try {
    const supabase = createMobileClient({
      supabaseUrl: "https://telemetry.invalid", supabaseAnonKey: "synthetic",
      storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      getTraceContext: newMobileV2TraceContext, onRequestTrace: logMobileRequestTrace, onRequestFailure,
    });
    const name = "resolve_fieldops_tasks_v2";
    const request = (page: number) => callRpc({ supabase, schema: "api", name, params: { page } });
    const stale = request(0);
    await entered;
    const rpc = jest.fn(async (_name: string, { p_events }: Record<string, unknown>) => {
      const received = Array.isArray(p_events) ? p_events.length : 0;
      return { data: { received, accepted: received, deduped: 0 }, error: null };
    });
    const flush = () => flushFieldOpsMobileTelemetryEvents({ supabase: { rpc }, assertCurrent: async () => undefined });
    expect(await flush()).toBe(1);
    if (next === owner) await bindMobileTelemetryScope(null);
    await bindMobileTelemetryScope(next);
    finish(Response.json({}, { status: next === owner ? 403 : 200 }));
    if (next === owner) await expect(stale).rejects.toThrow();
    else await stale;
    transport.mockClear();
    await Promise.all([1, 2].map(request));
    expect(await flush()).toBe(4);
    expect(onRequestFailure).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(2);
    const logs = debug.mock.calls.filter(([tag]) => tag === "MV2-RPC").map(([, body]) => JSON.parse(String(body)));
    const delivered = rpc.mock.calls[1]![1].p_events as MobileTelemetryEvent[];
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
      expect(delivered.filter(e => e.traceparent === traceparent)).toMatchObject([
        { event_type: "mobile.http.start", organization_id: next.organizationId, user_id: next.userId },
        { event_type: "mobile.http.end", organization_id: next.organizationId, user_id: next.userId },
      ]);
      return correlationId;
    });
    expect(new Set(ids).size).toBe(2);
  } finally {
    transport.mockRestore();
    debug.mockRestore();
  }
});

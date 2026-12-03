import type { LocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  fieldopsRouteQuery,
  projectMobileV2TodaySummary,
  type MobileV2RouteEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const fallback: MobileV2RouteEnvelope = {
  rows: [],
  totalStops: 0,
  routeId: null,
  routeRunId: null,
  manifestSummary: null,
  currency: "SAR",
  today: projectMobileV2TodaySummary([], "SAR"),
};

function stopTask(sequence: number, eta: string | null, status: string) {
  return {
    task_id: `stop:test-${sequence}`,
    title: `Test stop ${sequence}`,
    route: `/mobile/stop/test-${sequence}`,
    urgency: sequence === 1 ? "now" : "today",
    eta_iso: eta,
    meta: { route_run_id: "test-route", sequence_order: sequence, route_stop_status: status },
  };
}

function routeQuery(locale: LocaleCode, timeZone: string) {
  const client = {
    rpc: async () => ({
      data: [
        stopTask(1, "2026-05-17T11:05:00.000Z", "pending"),
        stopTask(2, "2026-05-17T21:15:00.000Z", "pending"),
        stopTask(3, null, "done"),
        stopTask(4, "invalid", "failed"),
      ],
      error: null,
    }),
    schema: () => ({ rpc: async () => ({ data: [], error: null }) }),
  } as unknown as Parameters<typeof fieldopsRouteQuery>[0]["supabase"];
  const options = { fallback, locale, timeZone };
  return fieldopsRouteQuery({ supabase: client, activeRole: "driver" }, options);
}

test.each([
  ["en", "2:05 PM", "12:15 AM"],
  ["ar", "٢:٠٥ م", "١٢:١٥ ص"],
] as const)("Route and Today show %s ETAs in the display time zone", async (locale, active, finish) => {
  const route = await routeQuery(locale, "Asia/Riyadh").queryFn();
  expect(route.rows.map((stop) => stop.sla)).toEqual([active, finish, "—", "—"]);
  expect(route.today.activeStop?.sla).toBe(active);
  // 21:15 UTC on May 17 is 00:15 in Riyadh on May 18.
  expect(route.today.etaFinish).toBe(finish);
});

test("the route cache distinguishes display locale and time zone", () => {
  const en = routeQuery("en", "Asia/Riyadh");
  expect(en.queryKey).not.toEqual(routeQuery("ar", "Asia/Riyadh").queryKey);
  expect(en.queryKey).not.toEqual(routeQuery("en", "UTC").queryKey);
});

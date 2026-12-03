import { MOBILE_V2_PREVIEW_ROUTE } from "../../../apps/fieldops/src/fixtures/mobile-v2-route-fixtures";
import { MOBILE_V2_PREVIEW_TODAY } from "../../../apps/fieldops/src/fixtures/mobile-v2-today-fixtures";
import { formatFieldOpsSubmittedTime, getStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  fieldopsRouteQuery,
  projectMobileV2TodaySummary,
  type MobileV2RouteEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { applyMobileV2RouteView } from "../../../apps/fieldops/src/mobile-v2-tasks-views";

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

const routeTasks = [
  stopTask(1, "2026-05-17T11:05:00.000Z", "pending"),
  stopTask(2, "2026-05-17T21:15:00.000Z", "pending"),
  stopTask(3, null, "done"),
  stopTask(4, "invalid", "failed"),
];

function routeQuery(locale: LocaleCode, timeZone: string, tasks = routeTasks) {
  const client = {
    rpc: async () => ({
      data: tasks,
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

test.each([
  ["en", "1:45 AM"],
  ["ar", "١:٤٥ ص"],
] as const)("closeout shows the exact %s clock label", (locale, expected) => {
  expect(formatFieldOpsSubmittedTime("2026-03-08T06:45:00Z", locale, "America/New_York")).toBe(expected);
});

test("the route cache distinguishes display locale and time zone", () => {
  const en = routeQuery("en", "Asia/Riyadh");
  expect(en.queryKey).not.toEqual(routeQuery("ar", "Asia/Riyadh").queryKey);
  expect(en.queryKey).not.toEqual(routeQuery("en", "UTC").queryKey);
});

const windowTasks = [
  ...routeTasks,
  stopTask(5, "2026-05-17T10:00:00.000Z", "pending"),
  stopTask(6, "2026-05-17T08:00:00.000Z", "pending"),
];

test.each([
  ["en", "11:00 AM", "1:00 PM"],
  ["ar", "١١:٠٠ ص", "١:٠٠ م"],
] as const)("Route views order %s ETAs chronologically", async (locale, lateMorning, midday) => {
  const route = await routeQuery(locale, "Asia/Riyadh", windowTasks).queryFn();
  const result = applyMobileV2RouteView(route.rows, { statusFilter: [], codOnly: false, sort: "sla", group: "none" }, "");
  expect(result.rows.map(({ seq }) => seq)).toEqual([6, 5, 1, 2, 3, 4]);
  expect(result.rows.slice(0, 2).map(({ sla }) => sla)).toEqual([lateMorning, midday]);
});

test.each(["en", "ar"] as const)("Route views group %s ETAs by the display hour", async (locale) => {
  const route = await routeQuery(locale, "Asia/Riyadh", windowTasks).queryFn();
  const strings = getStrings(locale);
  const result = applyMobileV2RouteView(
    route.rows,
    { statusFilter: [], codOnly: false, sort: "sequence", group: "window" },
    "",
    strings,
  );
  const grouped = Object.fromEntries(result.groups.map(({ key, rows }) => [key, rows.map(({ seq }) => seq)]));
  expect(grouped).toEqual({
    [strings.taskViews.windowMidday]: [5, 6],
    [strings.taskViews.windowAfternoon]: [1],
    [strings.taskViews.windowMorning]: [2],
    [strings.taskViews.windowNone]: [3, 4],
  });
});

test.each(["en", "ar"] as const)("Route and Today use the %s unavailable label for invalid zones", async (locale) => {
  const route = await routeQuery(locale, "Invalid/Zone").queryFn();
  const { unavailable } = getStrings(locale).shell;
  expect(route.rows.map(({ sla }) => sla)).toEqual([unavailable, unavailable, "—", "—"]);
  expect(route.today.etaFinish).toBe(unavailable);
});

test("Route, Map and Today showcase use the 12-hour display clock in UTC", () => {
  expect(MOBILE_V2_PREVIEW_ROUTE.rows.map(({ sla }) => sla)).toEqual(
    ["9:30 AM", "10:00 AM", "11:30 AM", "10:15 AM", "11:45 AM", "12:30 PM"]
  );
  expect(MOBILE_V2_PREVIEW_ROUTE.mapActive.sla).toBe("11:30 AM");
  expect(MOBILE_V2_PREVIEW_TODAY.etaFinish).toBe("3:42 PM");
  expect(MOBILE_V2_PREVIEW_TODAY.activeStop.sla).toBe("2:00 PM");
});

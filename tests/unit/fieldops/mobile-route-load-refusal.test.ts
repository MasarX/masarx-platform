import { getFieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { redactDisplayErrorText } from "../../../apps/fieldops/src/mobile-display-error";
import { redactOutboxErrorText } from "@masarx/mobile-core";
import { projectMobileV2SyncQueueEntries } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import {
  isRouteLoadNotPlannedError,
  mobileV2RouteLoadScanFailureMessage,
  storableRouteLoadRefusal,
} from "../../../apps/fieldops/src/mobile-route-load-refusal";

// #2186: the V2 loader builds load scans from a cached planned task list. If the
// route departs between that read and the submit, record_scan_event_v1 refuses
// the write; the loader must say so in the user's language, not echo the RPC text.
function writeTimeRefusal(): Error {
  return Object.assign(
    new Error("mobile_v2_rpc:record_scan_event_v1 failed — route_load_not_planned"),
    { code: "23514", details: "route_load_not_planned" },
  );
}

test("recognises the writer refusal from the RPC error, its details or stored outbox text", () => {
  expect(isRouteLoadNotPlannedError(writeTimeRefusal())).toBe(true);
  expect(isRouteLoadNotPlannedError({ code: "23514", details: "route_load_not_planned" })).toBe(true);
  expect(isRouteLoadNotPlannedError('{"message":"route_load_not_planned"}')).toBe(true);
  expect(isRouteLoadNotPlannedError(new Error("mobile_v2_rpc:record_scan_event_v1 failed — Barcode does not match a parcel at this stop"))).toBe(false);
  expect(isRouteLoadNotPlannedError("route_load_not_planned_extra")).toBe(false);
  expect(isRouteLoadNotPlannedError(null)).toBe(false);
});

test.each(["en", "ar"] as const)("V2 loader shows the %s refusal when the route departs before submit", locale => {
  const strings = getFieldOpsStrings(locale);
  expect(mobileV2RouteLoadScanFailureMessage(writeTimeRefusal(), strings))
    .toBe(strings.actionFeedback.routeLoadClosedDetail);
});

test("V2 loader keeps the redacted error text for other failures", () => {
  const strings = getFieldOpsStrings("en");
  const other = new Error("mobile_v2_rpc:record_scan_event_v1 failed — Barcode does not match a parcel at this stop");
  expect(mobileV2RouteLoadScanFailureMessage(other, strings))
    .toBe(redactDisplayErrorText(other.message, "Route load scan failed"));
  expect(mobileV2RouteLoadScanFailureMessage("not an error", strings)).toBe("Route load scan failed");
  expect(getFieldOpsStrings("ar").actionFeedback.routeLoadClosedDetail)
    .not.toBe(strings.actionFeedback.routeLoadClosedDetail);
});

test("a refused V2 replay keeps its code through the outbox redactor and the sync queue explains it", () => {
  // The raw RPC message holds an em dash, which makes the redactor withhold the whole text.
  expect(redactOutboxErrorText(writeTimeRefusal().message)).not.toMatch(/route_load_not_planned/);
  const stored = storableRouteLoadRefusal(writeTimeRefusal()) as Error & { code?: string; details?: string };
  expect(stored).toMatchObject({ message: "route_load_not_planned", code: "23514", details: "route_load_not_planned" });
  const lastError = redactOutboxErrorText(stored.stack ?? stored.message);
  expect(isRouteLoadNotPlannedError(lastError)).toBe(true);

  const [refused, other] = projectMobileV2SyncQueueEntries([
    { id: "a", rpc: "record_scan_event_v1", status: "dead", created_at: "2026-12-08T00:00:00Z", last_error: lastError },
    { id: "b", rpc: "record_scan_event_v1", status: "dead", created_at: "2026-12-08T00:00:00Z", last_error: "exhausted" },
  ]);
  expect(refused.refusal).toBe("route_load_not_planned");
  expect(other).not.toHaveProperty("refusal");
});

test("other V2 replay errors are stored unchanged", () => {
  const other = new Error("network request failed");
  expect(storableRouteLoadRefusal(other)).toBe(other);
});

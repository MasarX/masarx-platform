import { createFieldOpsTimeFormatter, getStrings } from "../../../apps/fieldops/src/i18n";
import {
  localizeMobileV2LookupValues,
  localizeMobileV2ServerText,
  resolveMobileV2StopActivity,
} from "../../../apps/fieldops/src/mobile-v2-server-text";
import { resolveMobileV2ReturnReasonLabel } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import type { MobileV2LookupValue } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2StopTimelineEntry } from "../../../apps/fieldops/src/mobile-v2-stop-screen";

describe("FieldOps server words in the display language", () => {
  test.each([
    ["en", "express · box 2 · Olaya", "Express · 2 boxes · Olaya"],
    ["ar-SA", "express · Olaya", "سريع · Olaya"],
    ["ar-SA", "box 7", "٧ صناديق"],
    ["ar-AE", "~1.5 kg", "~1.5 كغ"],
  ])("%s: %s", (locale, text, expected) => {
    expect(localizeMobileV2ServerText(text, locale)).toBe(expected);
  });

  const row = (value: string, label: string, extra: Partial<MobileV2LookupValue> = {}): MobileV2LookupValue =>
    ({ value, label, description: "English help", ...extra }) as MobileV2LookupValue;

  test("a handover choice uses the server's Arabic label, then the known code, then the server label", () => {
    const catalog = getStrings("ar").stop.handoverModes;
    const rows = [
      row("named_recipient", "Named Recipient", { metadata: { label_ar: "المستلم نفسه" } } as Partial<MobileV2LookupValue>),
      row("locker", "Locker"),
      row("tenant_code", "Tenant choice"),
    ];
    const shown = localizeMobileV2LookupValues(rows, catalog, "ar-SA");
    expect(shown.map((entry) => entry.label)).toEqual(["المستلم نفسه", catalog.locker.label, "Tenant choice"]);
    expect(shown.map((entry) => entry.value)).toEqual(["named_recipient", "locker", "tenant_code"]);
    expect(shown.some((entry) => entry.description === "English help")).toBe(false);
    expect(localizeMobileV2LookupValues(rows, catalog, "en")).toBe(rows);
  });

  const entry = (over: Partial<MobileV2StopTimelineEntry>): MobileV2StopTimelineEntry =>
    ({ id: "e", label: "x", time: "09:00", icon: "check", tone: "neutral", ...over }) as MobileV2StopTimelineEntry;

  test("stop activity shows known events in words and hides internal ones", () => {
    const rows = [
      entry({ label: "shipment_created_notification_enqueued" }),
      entry({ label: "resolve_stop_detail" }),
      entry({ label: "route_run.optimized" }),
      entry({ key: "some_new_event", outcome: "done", label: "Internal note" }),
      entry({ key: "submit_proof", outcome: "failed", label: "customer said no" }),
      entry({ label: "Customer asked for the evening" }),
    ];
    expect(resolveMobileV2StopActivity(rows, "en").map((item) => item.label)).toEqual([
      "Message to the customer is on its way", "Delivery failed", "Customer asked for the evening",
    ]);
    expect(resolveMobileV2StopActivity(rows.slice(0, 5), "ar").map((item) => item.label)).toEqual([
      "رسالة العميل قيد الإرسال", getStrings("ar").stop.activityLabels.submit_proof_failed,
    ]);
  });

  test("a returned stop shows a known reason in words and never an internal code", () => {
    const ar = getStrings("ar");
    expect(resolveMobileV2ReturnReasonLabel("recipient_unavailable", ar)).toBe(ar.pod.reasonRecipientUnavailable);
    expect(resolveMobileV2ReturnReasonLabel("Customer unreachable", ar)).toBe(ar.stop.returnReasonNotRecorded);
    expect(resolveMobileV2ReturnReasonLabel("some_internal_code", ar)).toBe(ar.stop.returnReasonNotRecorded);
    expect(resolveMobileV2ReturnReasonLabel("العميل مسافر", ar)).toBe("العميل مسافر");
  });

  test("the event time follows the organization's time zone", () => {
    const clock = createFieldOpsTimeFormatter("en", "Asia/Dubai", { hour: "2-digit", minute: "2-digit" });
    const [shown] = resolveMobileV2StopActivity(
      [entry({ key: "submit_proof", outcome: "delivered", at: "2026-01-01T08:00:00Z", time: "11:00" })], "en", clock);
    expect(shown?.time).toMatch(/12:00/);
  });
});

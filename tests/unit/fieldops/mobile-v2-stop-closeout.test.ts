import { getStrings } from "../../../apps/fieldops/src/i18n";
import { parseMobileV2StopDetailEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { resolveMobileV2StopParcelDisplayState } from "../../../apps/fieldops/src/mobile-v2-stop-parcel-status";
import {
  formatMobileV2StopClosedAt,
  getMobileV2StopCloseoutStateLabel,
  isMobileV2StopClosedState,
  parseMobileV2TaskList,
  resolveMobileV2StopAllowedActions,
  resolveMobileV2StopCloseoutReasonLabel,
  resolveMobileV2StopCloseoutState,
} from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const stop = {
  id: "stop", seq: 1, customerInitials: "-", customerName: "Recipient", trackingCode: "FIXTURE",
  stopType: "delivery", hazards: [], etaMinutes: 0, distanceKm: 0, window: "",
  addressLines: [], parcels: [], proofChecklist: [], timeline: [],
};
const task = { task_id: "stop:fixture", title: "Stop", route: "/mobile/stop/fixture" };

test.each([
  ["failed", "failed", "Delivery failed", "فشل التسليم", ["mark_return_received"]],
  ["constructor", "unknown", "Unavailable", "غير متاح", []],
] as const)("parses and localizes %s in both stop reads", (rawState, state, en, ar, actions) => {
  const closeout = { state: rawState, reason_code: "recipient_unavailable", closed_at: "2026-11-20T10:30:00Z",
    allowed_actions: ["mark_return_received", 42] };
  const parsed = parseMobileV2StopDetailEnvelope({ ...stop, closeout }).closeout;
  expect(parsed).toEqual({ ...closeout, state, allowed_actions: actions });
  expect(parseMobileV2TaskList([{ ...task, meta: { closeout } }])[0]?.meta.closeout).toEqual(parsed);
  expect(getMobileV2StopCloseoutStateLabel(parsed!.state, getStrings("en"))).toBe(en);
  expect(getMobileV2StopCloseoutStateLabel(parsed!.state, getStrings("ar"))).toBe(ar);
});

test.each([[{}], [{ closed_at: 5 }], [["failed"]]])("drops malformed closeout %p", (closeout) => {
  expect(parseMobileV2StopDetailEnvelope({ ...stop, closeout })).not.toHaveProperty("closeout");
  expect(parseMobileV2TaskList([{ ...task, meta: { closeout, box_count: 2 } }])[0]?.meta).toEqual({ box_count: 2 });
});

test("resolves closeout state, allowed actions, reason labels, closing time, and parcel final states", () => {
  const failed = {
    state: "failed" as const,
    reason_code: "recipient_unavailable",
    closed_at: "2026-11-20T10:30:00Z",
    allowed_actions: ["reschedule_stop"],
  };
  expect(resolveMobileV2StopCloseoutState(failed, "done")).toBe("failed");
  expect(resolveMobileV2StopCloseoutState(undefined, "done")).toBe("delivered");
  expect(isMobileV2StopClosedState("open")).toBe(false);
  expect(isMobileV2StopClosedState("failed")).toBe(true);
  expect(isMobileV2StopClosedState("unknown")).toBe(true);

  expect([...resolveMobileV2StopAllowedActions(failed, null)]).toEqual(["reschedule_stop"]);
  expect([...resolveMobileV2StopAllowedActions({ ...failed, state: "unknown" }, null)]).toEqual([]);
  expect([...resolveMobileV2StopAllowedActions(undefined, "failed")]).toEqual([]);

  expect(resolveMobileV2StopCloseoutReasonLabel("recipient_unavailable", getStrings("en"))).toBe("Recipient unavailable");
  expect(resolveMobileV2StopCloseoutReasonLabel("recipient_unavailable", getStrings("ar"))).toBe("المستلم غير متاح");
  expect(resolveMobileV2StopCloseoutReasonLabel("partial_delivery", getStrings("ar"))).toBe("تسليم جزئي");
  expect(resolveMobileV2StopCloseoutReasonLabel("crushed", getStrings("en"))).toBe("Crushed");

  expect(formatMobileV2StopClosedAt("2026-11-20T10:30:00Z", "en-SA", "Asia/Riyadh")).toContain("1:30");
  expect(formatMobileV2StopClosedAt("2026-11-20T10:30:00Z", "ar-SA", "Asia/Riyadh")).toContain("١:٣٠");
  expect(formatMobileV2StopClosedAt("2026-11-20T10:30:00Z", "ar-AE", "Asia/Riyadh")).toContain("1:30");
  expect(formatMobileV2StopClosedAt(null, "en-SA", "Asia/Riyadh")).toBeNull();

  const pendingBox = { id: "b1", code: "BOX-1", status: "pending" as const };
  expect(resolveMobileV2StopParcelDisplayState(pendingBox, [], [pendingBox], "failed")).toBe("failed");
  expect(resolveMobileV2StopParcelDisplayState({ ...pendingBox, state: "held" }, [], [pendingBox], "open")).toBe("held");
  expect(resolveMobileV2StopParcelDisplayState(pendingBox, [], [pendingBox], "partial")).toBe("pending");
});

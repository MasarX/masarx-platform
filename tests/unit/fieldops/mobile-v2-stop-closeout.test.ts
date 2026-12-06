import { getStrings } from "../../../apps/fieldops/src/i18n";
import { parseMobileV2StopDetailEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { getMobileV2StopCloseoutStateLabel, parseMobileV2TaskList } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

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

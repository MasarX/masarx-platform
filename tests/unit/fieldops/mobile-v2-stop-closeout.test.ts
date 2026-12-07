import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

test("localizes all canonical dispatch_exception_reason codes, policy damage severities, and returns null for unmapped codes", () => {
  const en = getStrings("en");
  const ar = getStrings("ar");
  const canonicalCodes = [
    "no_answer",
    "customer_refused",
    "address_not_found",
    "address_incorrect",
    "phone_unreachable",
    "payment_issue",
    "package_damaged",
    "package_lost",
    "business_closed",
    "other",
  ] as const;

  for (const code of canonicalCodes) {
    const enLabel = resolveMobileV2StopCloseoutReasonLabel(code, en);
    const arLabel = resolveMobileV2StopCloseoutReasonLabel(code, ar);
    expect(enLabel).toBeTruthy();
    expect(enLabel).not.toBe(code);
    expect(arLabel).toBeTruthy();
    expect(arLabel).not.toMatch(/[A-Za-z]/);
  }

  const severities = [
    { id: "melted_box", label: "Melted in transit", color: "danger" as const },
    { id: "crushed", label: en.damageHold.severity.crushed, color: "danger" as const },
  ];
  expect(resolveMobileV2StopCloseoutReasonLabel("melted_box", en, undefined, severities)).toBe("Melted in transit");
  expect(resolveMobileV2StopCloseoutReasonLabel("crushed", ar, undefined, severities)).toBe(ar.damageHold.severity.crushed);

  for (const rawCode of ["server_internal_code_42", "unknown_reason_code", "__proto__", "constructor", "toString"]) {
    expect(resolveMobileV2StopCloseoutReasonLabel(rawCode, en)).toBeNull();
    expect(resolveMobileV2StopCloseoutReasonLabel(rawCode, ar)).toBeNull();
  }
});

test("enforces fail-closed server allowed_actions in resolver and preview-screen active-stop handlers", () => {
  const openLegacy = resolveMobileV2StopAllowedActions(undefined, null);
  expect(openLegacy.has("flag_damage_hold")).toBe(true);
  expect(openLegacy.has("reschedule_stop")).toBe(true);
  expect(openLegacy.has("mark_return_received")).toBe(false);

  for (const terminal of ["done", "failed", "partial"] as const) {
    expect([...resolveMobileV2StopAllowedActions(undefined, terminal)]).toEqual([]);
  }

  const unknownWithActions = {
    state: "unknown" as const,
    reason_code: null,
    closed_at: null,
    allowed_actions: ["flag_damage_hold", "reschedule_stop", "mark_return_received"],
  };
  expect([...resolveMobileV2StopAllowedActions(unknownWithActions, null)]).toEqual([]);

  const previewSource = readFileSync(
    resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
    "utf8",
  );
  const expectedGuards: ReadonlyArray<readonly [string, string]> = [
    ["openDamageHoldForActiveStop", "flag_damage_hold"],
    ["openRescheduleForActiveStop", "reschedule_stop"],
    ["markReturnReceivedForActiveStop", "mark_return_received"],
    ["handleSubmitReschedule", "reschedule_stop"],
    ["handleSubmitDamageHold", "flag_damage_hold"],
  ];
  for (const [handlerName, actionName] of expectedGuards) {
    const start = previewSource.indexOf(`const ${handlerName} = React.useCallback`);
    expect(start).toBeGreaterThan(-1);
    const snippet = previewSource.slice(start, start + 400);
    expect(snippet).toContain(
      `resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("${actionName}")`,
    );
  }
});

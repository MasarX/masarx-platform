/** @jest-environment jsdom */
// #1775: closed stops (failed, delivered, partial, held, returned, skipped,
// cancelled, unknown) replace the open-work Required proof checklist and
// "scan to verify" prompts with the server-driven outcome panel, parcel final
// state chips, and server-gated allowed actions in English and Arabic.
import * as React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS, resolveDirectionForLocale, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { parseMobileV2StopDetailEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  formatMobileV2StopHeader,
  MobileV2StopScreen,
  type MobileV2StopDetail,
  type MobileV2StopScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
    AccessibilityInfo: { ...web.AccessibilityInfo, announceForAccessibility: jest.fn() },
  };
});
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return {
    __esModule: true,
    default: Shape,
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const theme = MOBILE_V2_THEMES.hivis;
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
const CLOSED_AT = "2026-11-20T10:30:00Z";
const TIME_ZONE = "Asia/Riyadh";

afterEach(() => {
  cleanup();
  Platform.OS = "web";
  announce.mockClear();
});

function buildStop(overrides: Record<string, unknown> = {}): MobileV2StopDetail {
  return parseMobileV2StopDetailEnvelope({
    ...MOBILE_V2_PREVIEW_STOP,
    id: "1775",
    seq: 1,
    customerName: "مستلم تجريبي",
    trackingCode: "1775",
    window: "10:00",
    addressLines: ["شارع الاختبار"],
    addressNote: undefined,
    hazards: [],
    parcelsTotalLabel: undefined,
    parcels: [
      { id: "box-1", code: "1775-1", status: "pending", state: "failed" },
    ],
    proofChecklist: [
      { key: "scan", label: "مسح الطرد", status: "pending" },
      { key: "photo", label: "صورة الطرد", status: "pending" },
      { key: "sig", label: "توقيع العميل", status: "pending" },
    ],
    timeline: [],
    cod: undefined,
    paymentCollection: undefined,
    ...overrides,
  });
}

function renderStop(
  locale: string,
  stop: MobileV2StopDetail,
  extraProps: Partial<MobileV2StopScreenProps> = {},
) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: React.createElement(MobileV2StopScreen, {
        theme,
        locale,
        timeZone: TIME_ZONE,
        stop,
        onScanParcel: noop,
        onParcelPress: noop,
        onDamageHold: noop,
        onReschedule: noop,
        onMarkReturnReceived: noop,
        onProofPress: noop,
        onPodSubmit: noop,
        onFail: noop,
        ...extraProps,
      }),
    }),
  );
}

function visibleTextAndLabels(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) {
    values.push(el.getAttribute("aria-label") ?? "");
  }
  return values;
}

describe("MobileV2StopScreen closed/failed stop UI (#1775)", () => {
  test.each([
    ["en-SA", EN_STRINGS, "ltr", "1:30", false],
    ["ar-SA", AR_STRINGS, "rtl", "١:٣٠", true],
    ["ar-AE", AR_STRINGS, "rtl", "1:30", false],
  ] as const)(
    "failed stop shows outcome panel, localized reason and org-timezone time without open proof/scan prompts in %s",
    (locale, strings, dir, expectedClock, expectArabicDigits) => {
      const stop = buildStop({
        closeout: {
          state: "failed",
          reason_code: "recipient_unavailable",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      const view = renderStop(locale, stop);

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(document.documentElement.dir).toBe(dir);

      const panel = screen.getByTestId("mobile-v2-stop-closeout-panel");
      expect(within(panel).getByText(strings.stop.deliveryFailed)).toBeTruthy();
      expect(within(panel).getByText(strings.stop.closeoutReason.replace("{reason}", strings.pod.reasonRecipientUnavailable))).toBeTruthy();

      const timeNode = screen.getByTestId("mobile-v2-stop-closeout-time");
      expect(timeNode.textContent).toContain(expectedClock);
      expect(timeNode.textContent).not.toContain("10:30");
      expect(timeNode.textContent).not.toContain("١٠:٣٠");
      if (expectArabicDigits) {
        expect(timeNode.textContent).toMatch(/[٠-٩]/);
      } else {
        expect(timeNode.textContent).not.toMatch(/[٠-٩]/);
      }

      const statusNode = screen.getByTestId("mobile-v2-stop-closeout-status");
      expect(statusNode.getAttribute("role")).toBe("status");
      expect(statusNode.getAttribute("aria-live")).toBe("polite");

      // Open-work proof & scan prompts must not appear on a closed stop.
      expect(screen.queryByText(strings.stop.requiredProof)).toBeNull();
      expect(screen.queryByText("0/3")).toBeNull();
      expect(screen.queryByText("٠/٣")).toBeNull();
      expect(screen.queryByText(strings.stop.proofRequired)).toBeNull();
      expect(screen.queryByText(strings.stop.scanToVerify)).toBeNull();
      expect(screen.queryByTestId("mobile-v2-stop-scan-parcel")).toBeNull();

      // Open-stop footer mutations and disallowed actions are not rendered.
      expect(screen.queryByRole("button", { name: strings.stop.cantDeliver })).toBeNull();
      expect(screen.queryByRole("button", { name: strings.stop.startDelivery })).toBeNull();
      expect(screen.queryByRole("button", { name: strings.stop.reportDamagedParcel })).toBeNull();
      expect(screen.queryByRole("button", { name: strings.stop.rescheduleDelivery })).toBeNull();
      expect(screen.queryByRole("button", { name: strings.stop.markReturnReceived })).toBeNull();

      // Parcel shows its final state chip instead of "scan to verify".
      expect(screen.getByText(strings.stop.parcelState.failed)).toBeTruthy();

      // Footer shows the disabled closed state label.
      const footer = screen.getByRole("button", { name: strings.stop.deliveryFailed });
      expect(footer.getAttribute("aria-disabled")).toBe("true");

      // Arabic renders without leaked English UI copy.
      if (locale === "ar-SA") {
        const english = visibleTextAndLabels().filter((text) => /[A-Za-z]{2,}/.test(text));
        expect(english).toEqual([]);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS],
    ["ar-SA", AR_STRINGS],
  ] as const)(
    "announces the closed-stop outcome once on iOS and does not repeat on unchanged rerender (%s)",
    (locale, strings) => {
      Platform.OS = "ios";
      const stop = buildStop({
        closeout: {
          state: "failed",
          reason_code: "recipient_unavailable",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      const view = renderStop(locale, stop);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0][0]).toContain(strings.stop.deliveryFailed);
      expect(announce.mock.calls[0][0]).toContain(strings.pod.reasonRecipientUnavailable);

      view.rerender(
        React.createElement(MobileV2ThemeProvider, {
          storage,
          initialPrefs: {
            ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
            locale,
            direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
          },
          children: React.createElement(MobileV2StopScreen, {
            theme,
            locale,
            timeZone: TIME_ZONE,
            stop,
          }),
        }),
      );
      expect(announce).toHaveBeenCalledTimes(1);
    },
  );

  test.each([
    ["delivered", "delivered", "deliveryCompleted", "delivered", "delivered"],
    ["partial", "partial_delivery", "partialDeliveryRecorded", "delivered", "pending"],
    ["held", "crushed", "closeoutHeld", "held", "pending"],
    ["returned", null, "closeoutReturned", "returned", "returned"],
    ["skipped", null, "closeoutSkipped", "pending", "pending"],
    ["cancelled", null, "closeoutCancelled", "pending", "pending"],
    ["future_state", "unknown_reason_code", "unavailable", "pending", "pending"],
  ] as const)(
    "covers closed state %s without required proof or scan-to-verify prompts",
    (rawState, reasonCode, labelKey, firstParcelState, secondParcelState) => {
      const stop = buildStop({
        parcels: [
          { id: "box-1", code: "1775-1", status: "pending", state: firstParcelState },
          { id: "box-2", code: "1775-2", status: "pending", state: secondParcelState },
        ],
        proofChecklist: [
          { key: "photo", label: "Parcel photo", status: "done" },
          { key: "sig", label: "Customer signature", status: "pending" },
        ],
        closeout: {
          state: rawState,
          reason_code: reasonCode,
          closed_at: CLOSED_AT,
          allowed_actions: rawState === "cancelled" ? ["mark_return_received"] : [],
        },
      });
      renderStop("en-SA", stop);

      const expectedLabel = labelKey === "unavailable"
        ? EN_STRINGS.shell.unavailable
        : EN_STRINGS.stop[labelKey];
      const panel = screen.getByTestId("mobile-v2-stop-closeout-panel");
      expect(within(panel).getByText(expectedLabel)).toBeTruthy();

      // Already-captured proof renders as a non-interactive read-only row (not a button); pending proof and "required" do not.
      expect(screen.getByText(EN_STRINGS.stop.capturedProof)).toBeTruthy();
      const capturedRow = screen.getByLabelText(`${EN_STRINGS.stop.proofItem.photo}, ${EN_STRINGS.home.counter_done}`);
      expect(capturedRow).toBeTruthy();
      expect(capturedRow.getAttribute("role")).toBeNull();
      expect(screen.queryByRole("button", { name: `${EN_STRINGS.stop.proofItem.photo}, ${EN_STRINGS.home.counter_done}` })).toBeNull();
      expect(screen.queryByText(EN_STRINGS.stop.proofItem.sig)).toBeNull();
      expect(screen.queryByText(EN_STRINGS.stop.requiredProof)).toBeNull();
      expect(screen.queryByText(EN_STRINGS.stop.proofRequired)).toBeNull();
      expect(screen.queryByText(EN_STRINGS.stop.scanToVerify)).toBeNull();
      expect(screen.queryByTestId("mobile-v2-stop-scan-parcel")).toBeNull();

      // Closed-stop parcel header shows final parcel count instead of an open scan fraction (0/2).
      expect(screen.getByText("2")).toBeTruthy();
      expect(screen.queryByText("0/2")).toBeNull();

      // Fail-closed unknown state never leaks raw/humanized reason codes.
      if (rawState === "future_state") {
        expect(within(panel).getByText(EN_STRINGS.stop.closeoutRecorded.replace("{state}", EN_STRINGS.shell.unavailable))).toBeTruthy();
        expect(screen.queryByText(/unknown[ _]reason[ _]code/i)).toBeNull();
      }

      if (rawState === "cancelled") {
        expect(screen.getByRole("button", { name: EN_STRINGS.stop.markReturnReceived })).toBeTruthy();
        expect(screen.queryByRole("button", { name: EN_STRINGS.stop.rescheduleDelivery })).toBeNull();
        expect(screen.queryByRole("button", { name: EN_STRINGS.stop.reportDamagedParcel })).toBeNull();
      } else {
        expect(screen.queryByRole("button", { name: EN_STRINGS.stop.markReturnReceived })).toBeNull();
        expect(screen.queryByRole("button", { name: EN_STRINGS.stop.rescheduleDelivery })).toBeNull();
        expect(screen.queryByRole("button", { name: EN_STRINGS.stop.reportDamagedParcel })).toBeNull();
      }
    },
  );

  test("renders only server-allowed actions and keeps unavailable allowed actions focusable with aria-disabled and aria-describedby", () => {
    const onDamageHold = jest.fn();
    const onReschedule = jest.fn();
    const onMarkReturnReceived = jest.fn();
    const onParcelPress = jest.fn();

    const stop = buildStop({
      closeout: {
        state: "failed",
        reason_code: "recipient_unavailable",
        closed_at: CLOSED_AT,
        allowed_actions: ["flag_damage_hold", "mark_return_received"],
      },
    });
    renderStop("en-SA", stop, {
      onDamageHold,
      onReschedule,
      onMarkReturnReceived,
      onParcelPress,
      unavailableActions: {
        mark_return_received: EN_STRINGS.stop.markingReturnReceived,
      },
    });

    // Allowed and available action fires its handler.
    const damageBtn = screen.getByRole("button", { name: EN_STRINGS.stop.reportDamagedParcel });
    expect(damageBtn.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(damageBtn);
    expect(onDamageHold).toHaveBeenCalledTimes(1);

    // Parcel selection remains active when flag_damage_hold is allowed.
    fireEvent.click(screen.getByRole("button", { name: "Parcel 1775-1 failed" }));
    expect(onParcelPress).toHaveBeenCalledWith("box-1");

    // Disallowed action is not rendered at all (no muted look-alike).
    expect(screen.queryByRole("button", { name: EN_STRINGS.stop.rescheduleDelivery })).toBeNull();

    // Allowed but temporarily unavailable action stays focusable with aria-disabled + aria-describedby.
    const returnBtn = screen.getByRole("button", { name: EN_STRINGS.stop.markReturnReceived });
    expect(returnBtn.getAttribute("aria-disabled")).toBe("true");
    expect(returnBtn.tabIndex).toBe(0);
    const describedBy = returnBtn.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const reasonEl = document.getElementById(describedBy!);
    expect(reasonEl?.textContent).toBe(EN_STRINGS.stop.markingReturnReceived);
    fireEvent.click(returnBtn);
    expect(onMarkReturnReceived).not.toHaveBeenCalled();
  });

  test("renders custom policy fail reason and custom damage severity labels when configured", () => {
    const stop = buildStop({
      closeout: {
        state: "failed",
        reason_code: "gate_locked",
        closed_at: CLOSED_AT,
        allowed_actions: [],
      },
    });
    const view = renderStop("en-SA", stop, {
      failReasons: [
        {
          code: "gate_locked",
          label: "Gate locked by security",
          reattempt: true,
          photo: false,
          note: true,
          escalate: false,
          codOnly: false,
        },
      ],
    });
    expect(
      screen.getByText(EN_STRINGS.stop.closeoutReason.replace("{reason}", "Gate locked by security")),
    ).toBeTruthy();
    view.unmount();

    const heldStop = buildStop({
      closeout: {
        state: "held",
        reason_code: "heat_exposed",
        closed_at: CLOSED_AT,
        allowed_actions: [],
      },
    });
    renderStop("en-SA", heldStop, {
      damageSeverities: [
        { id: "heat_exposed", label: "Heat exposed", color: "danger" },
      ],
    });
    expect(
      screen.getByText(EN_STRINGS.stop.closeoutReason.replace("{reason}", "Heat exposed")),
    ).toBeTruthy();
  });

  test.each([
    ["en-SA", EN_STRINGS, "2", "0/2"],
    ["ar-SA", AR_STRINGS, "٢", "٠/٢"],
    ["ar-AE", AR_STRINGS, "2", "0/2"],
  ] as const)(
    "falls back without leaking raw reason codes, localizes canonical no_answer, and avoids scan fractions on closed stops in %s",
    (locale, strings, expectedParcelCount, forbiddenFraction) => {
      // 1. Canonical dispatch_exception_reason (no_answer) renders localized text + final parcel count (never 0/2).
      const canonicalStop = buildStop({
        parcels: [
          { id: "box-1", code: "1775-1", status: "pending", state: "failed" },
          { id: "box-2", code: "1775-2", status: "pending", state: "failed" },
        ],
        closeout: {
          state: "failed",
          reason_code: "no_answer",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      const canonicalView = renderStop(locale, canonicalStop);
      expect(
        screen.getByText(strings.stop.closeoutReason.replace("{reason}", strings.stop.closeoutReasons.no_answer)),
      ).toBeTruthy();
      expect(screen.getByText(expectedParcelCount)).toBeTruthy();
      expect(screen.queryByText(forbiddenFraction)).toBeNull();
      if (locale === "ar-SA") {
        const english = visibleTextAndLabels().filter((text) => /[A-Za-z]{2,}/.test(text));
        expect(english).toEqual([]);
      }
      canonicalView.unmount();

      // 2. Unmapped server reason_code falls back to closeoutRecorded with zero raw/humanized token leaked.
      const unmappedStop = buildStop({
        closeout: {
          state: "failed",
          reason_code: "internal_ops_retry_42",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      const unmappedView = renderStop(locale, unmappedStop);
      expect(
        screen.getByText(strings.stop.closeoutRecorded.replace("{state}", strings.stop.deliveryFailed)),
      ).toBeTruthy();
      expect(screen.queryByText(/internal[ _]ops[ _]retry/i)).toBeNull();
      if (locale === "ar-SA") {
        const english = visibleTextAndLabels().filter((text) => /[A-Za-z]{2,}/.test(text));
        expect(english).toEqual([]);
      }
      unmappedView.unmount();

      // 3. Unknown closeout state suppresses reason even when reason_code is known.
      const unknownStop = buildStop({
        closeout: {
          state: "future_state",
          reason_code: "recipient_unavailable",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      renderStop(locale, unknownStop);
      expect(
        screen.getByText(strings.stop.closeoutRecorded.replace("{state}", strings.shell.unavailable)),
      ).toBeTruthy();
      expect(screen.queryByText(new RegExp(strings.pod.reasonRecipientUnavailable))).toBeNull();
      if (locale === "ar-SA") {
        const english = visibleTextAndLabels().filter((text) => /[A-Za-z]{2,}/.test(text));
        expect(english).toEqual([]);
      }
    },
  );

  test("keeps open stops showing Required proof, scan prompts, and open-stop actions unchanged", () => {
    Platform.OS = "ios";
    const stop = buildStop({
      parcels: [{ id: "box-1", code: "1775-1", status: "pending", state: "pending" }],
      closeout: {
        state: "open",
        reason_code: null,
        closed_at: null,
        allowed_actions: ["reschedule_stop", "flag_damage_hold"],
      },
    });
    renderStop("en-SA", stop);

    expect(screen.queryByTestId("mobile-v2-stop-closeout-panel")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
    expect(screen.getByText(EN_STRINGS.stop.requiredProof)).toBeTruthy();
    expect(screen.getByText("0/1")).toBeTruthy();
    expect(screen.getByText("0/3")).toBeTruthy();
    expect(screen.getAllByText(EN_STRINGS.stop.proofRequired)).toHaveLength(3);
    expect(screen.getByText(EN_STRINGS.stop.scanToVerify)).toBeTruthy();
    expect(screen.getByTestId("mobile-v2-stop-scan-parcel")).toBeTruthy();
    expect(screen.getByRole("button", { name: EN_STRINGS.stop.cantDeliver })).toBeTruthy();
    expect(screen.getByRole("button", { name: EN_STRINGS.stop.startDelivery })).toBeTruthy();
    expect(screen.getByRole("button", { name: EN_STRINGS.stop.reportDamagedParcel })).toBeTruthy();
    expect(screen.getByRole("button", { name: EN_STRINGS.stop.rescheduleDelivery })).toBeTruthy();
    expect(screen.queryByRole("button", { name: EN_STRINGS.stop.markReturnReceived })).toBeNull();
  });

  test.each([
    ["en-SA", "1×", "Stop 1 of 1", "0"],
    ["ar-SA", "\u2068١×\u2069", "المحطة ١ من ١", "٠"],
    ["ar-AE", "\u20681×\u2069", "المحطة 1 من 1", "0"],
  ] as const)(
    "failed stop with RPC 1x parcel label formats count in %s digits and never displays 0 total stops (#2065)",
    (locale, expectedParcelsLabel, expectedHeaderTitle, forbiddenZeroDigit) => {
      const stop = buildStop({
        seq: 1,
        stopCount: 1,
        parcelsTotalLabel: "1x",
        closeout: {
          state: "failed",
          reason_code: "recipient_unavailable",
          closed_at: CLOSED_AT,
          allowed_actions: [],
        },
      });
      renderStop(locale, stop);

      const summary = screen.getByTestId("mobile-v2-stop-parcels-total").textContent ?? "";
      expect(summary).toBe(expectedParcelsLabel);
      expect(summary).not.toContain("1x");
      if (locale === "ar-SA") {
        expect(summary).not.toMatch(/[0-9A-Za-z]/);
      } else {
        expect(summary).not.toMatch(/[٠-٩]/);
      }

      const header = formatMobileV2StopHeader(stop, 0, locale);
      expect(header.title).toBe(expectedHeaderTitle);
      expect(header.title).not.toContain(forbiddenZeroDigit);
    },
  );
});

/** @jest-environment jsdom */
// #1298: the FieldOps V2 login error reaches screen readers (WCAG 2.2 SC 4.1.3). It is an
// assertive alert with a live region on Android and web, and iOS, which has no live regions,
// speaks it once when it appears. The V2 login has no wait state: its preview gate makes no request.
import React from "react";
import { render, screen } from "@testing-library/react";
import { MobileV2LoginScreen, type MobileV2LoginScreenProps } from "../../apps/fieldops/src/mobile-v2-login-screen";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
    AccessibilityInfo: { ...web.AccessibilityInfo, announceForAccessibility: jest.fn() },
  };
}, { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const noop = () => undefined;

function login(locale: string, errorMessage: string | null): React.ReactElement {
  const props: MobileV2LoginScreenProps = {
    theme: MOBILE_V2_THEMES.light,
    locale,
    brandGlyph: "M",
    step: "otp",
    employeeId: "DRV0000",
    otp: "000000",
    otpMaskedPhone: "•••• 0000",
    errorMessage,
    versionLabel: "Synthetic version",
    onEmployeeIdChange: noop,
    onOtpChange: noop,
    onSubmit: noop,
    onGoToSignup: noop,
  };
  return <MobileV2LoginScreen {...props} />;
}

afterEach(() => {
  Platform.OS = "web";
  announce.mockClear();
});

describe("the FieldOps V2 login error (#1298)", () => {
  test.each([
    ["en-SA", EN_STRINGS.auth.signInFailed],
    ["ar-SA", AR_STRINGS.auth.signInFailed],
  ])("on iOS it is an assertive alert, spoken once when it appears and not when it clears (%s)", (locale, message) => {
    Platform.OS = "ios";
    const view = render(login(locale, null));
    expect(screen.queryByRole("alert")).toBeNull();

    view.rerender(login(locale, message));
    view.rerender(login(locale, message));
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent(message);
    expect(error).toHaveAttribute("aria-live", "assertive");
    expect(announce.mock.calls).toEqual([[message]]);

    view.rerender(login(locale, null));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(announce).toHaveBeenCalledTimes(1);
  });

  test.each(["android", "web"])("on %s it is left to the assertive live region", (os) => {
    Platform.OS = os;
    render(login("en-SA", EN_STRINGS.auth.signInFailed));
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent(EN_STRINGS.auth.signInFailed);
    expect(error).toHaveAttribute("aria-live", "assertive");
    expect(announce).not.toHaveBeenCalled();
  });
});

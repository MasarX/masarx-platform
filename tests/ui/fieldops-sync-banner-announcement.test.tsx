/** @jest-environment jsdom */
// #1346: the FieldOps V2 offline and queued-sync banner announces its message politely
// (WCAG 2.2 SC 4.1.3) and stays a button. Android and web read its live region; iOS,
// which has no live regions, speaks the message once when it appears or changes.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { SyncBanner } from "../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../apps/fieldops/src/mobile-v2-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
  type MobileV2LocaleCode,
} from "../../apps/fieldops/src/mobile-v2-display-prefs";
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
// The real package loads React Native's untransformed Flow source, so the suite would fail to load.
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const theme = MOBILE_V2_THEMES.light;
const storage = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

afterEach(() => {
  Platform.OS = "web";
  announce.mockClear();
});

type BannerState = { online: boolean; syncing: boolean; queueCount: number };

function banner(locale: MobileV2LocaleCode, state: BannerState, onPress: () => void = () => undefined): React.ReactElement {
  return (
    <MobileV2ThemeProvider
      storage={storage}
      initialPrefs={{ ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) }}
    >
      <SyncBanner theme={theme} {...state} onPress={onPress} />
    </MobileV2ThemeProvider>
  );
}

describe.each([
  ["en-SA", EN_STRINGS.shell],
  ["ar-SA", AR_STRINGS.shell],
] as const)("the FieldOps V2 sync banner (%s)", (locale, strings) => {
  const label = (status: string) =>
    strings.bannerLabel.replace("{status}", status).replace("{changes}", strings.savedChangesTwo);
  const offline = label(strings.offline);
  const syncing = label(strings.bannerSending);

  test("is a button with a polite live region that keeps its action", () => {
    const onPress = jest.fn();
    render(banner(locale, { online: false, syncing: false, queueCount: 2 }, onPress));
    const button = screen.getByRole("button", { name: offline });
    expect(button).toHaveAttribute("aria-live", "polite");
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  test("on iOS it speaks the offline message once, then the syncing message when it changes", () => {
    Platform.OS = "ios";
    const view = render(banner(locale, { online: false, syncing: false, queueCount: 2 }));
    view.rerender(banner(locale, { online: false, syncing: false, queueCount: 2 }));
    expect(announce.mock.calls).toEqual([[offline]]);

    view.rerender(banner(locale, { online: true, syncing: true, queueCount: 2 }));
    expect(announce.mock.calls).toEqual([[offline], [syncing]]);
    expect(screen.getByRole("button", { name: syncing })).toHaveAttribute("aria-live", "polite");
  });

  test.each(["android", "web"])("on %s it leaves the message to the live region", (os) => {
    Platform.OS = os;
    render(banner(locale, { online: false, syncing: false, queueCount: 2 }));
    expect(announce).not.toHaveBeenCalled();
  });
});

test("an empty queue shows no banner and announces nothing", () => {
  Platform.OS = "ios";
  render(banner("en-SA", { online: false, syncing: false, queueCount: 0 }));
  expect(screen.queryByRole("button")).toBeNull();
  expect(announce).not.toHaveBeenCalled();
});

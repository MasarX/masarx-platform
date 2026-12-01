/** @jest-environment jsdom */
// #969, #1297, #1299: the shared FieldOps list state view announces its loading and
// error panels (WCAG 2.2 SC 4.1.3) through the shared status announcement module.
// Loading is polite and announced once; the error is an assertive alert that holds the
// title, message and retry, and iOS speaks it once when it appears.
import React from "react";
import { render, screen, within } from "@testing-library/react";
import {
  MobileV2ListStateView,
  type MobileV2ListStateViewProps,
} from "../../apps/fieldops/src/mobile-v2-list-state-view";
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
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Path: Stub, Rect: Stub };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;

afterEach(() => {
  Platform.OS = "web";
  announce.mockClear();
});

function view(props: Partial<MobileV2ListStateViewProps> = {}): React.ReactElement {
  return (
    <MobileV2ListStateView
      theme={MOBILE_V2_THEMES.light}
      locale="en"
      isLoading={false}
      isError={false}
      onRetry={() => undefined}
      {...props}
    >
      {"Synthetic list rows"}
    </MobileV2ListStateView>
  );
}

describe("MobileV2ListStateView announcements", () => {
  test("the loading panel is a polite status, announced on iOS once across re-renders", () => {
    Platform.OS = "ios";
    const rendered = render(view({ isLoading: true }));
    rendered.rerender(view({ isLoading: true }));

    const loading = screen.getByText(EN_STRINGS.listState.loading);
    expect(loading).toHaveAttribute("role", "status");
    expect(loading).toHaveAttribute("aria-live", "polite");
    expect(announce.mock.calls).toEqual([[EN_STRINGS.listState.loading]]);
  });

  test("the error panel is an assertive alert holding the title, message and retry", () => {
    render(view({ isError: true }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("aria-live", "assertive");
    expect(alert).toHaveTextContent(EN_STRINGS.listState.errorTitle);
    expect(alert).toHaveTextContent(EN_STRINGS.listState.errorMessage);
    expect(within(alert).getByRole("button", { name: EN_STRINGS.listState.retryAccessibility })).toBeTruthy();
  });

  test.each([
    ["en", EN_STRINGS],
    ["ar", AR_STRINGS],
  ] as const)("on iOS the %s error is spoken once when it appears", (locale, strings) => {
    Platform.OS = "ios";
    const rendered = render(view({ locale, isLoading: true }));
    announce.mockClear();

    rendered.rerender(view({ locale, isError: true }));
    rendered.rerender(view({ locale, isError: true }));
    expect(announce.mock.calls).toEqual([
      [`${strings.listState.errorTitle}. ${strings.listState.errorMessage}`],
    ]);
  });

  test("on iOS the caller's error text is what is spoken", () => {
    Platform.OS = "ios";
    render(view({ isError: true, errorTitle: "Synthetic title", errorMessage: "Synthetic message" }));
    expect(announce.mock.calls).toEqual([["Synthetic title. Synthetic message"]]);
  });

  test.each(["android", "web"])("on %s the live regions speak, with no explicit announcement", (os) => {
    Platform.OS = os;
    const rendered = render(view({ isLoading: true }));
    rendered.rerender(view({ isError: true }));
    expect(announce).not.toHaveBeenCalled();
  });

  test("the ready state announces nothing and shows the list", () => {
    Platform.OS = "ios";
    render(view());
    expect(screen.getByText("Synthetic list rows")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
  });
});

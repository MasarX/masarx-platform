/** @jest-environment jsdom */
// #1328: StatusText speaks its own message on iOS. With element children it cannot
// read the visible text, so callers pass `announcement`, and development builds warn
// when they do not.
import React from "react";
import { render, screen } from "@testing-library/react";
import { Text } from "react-native";
import { StatusText } from "../../apps/fieldops/src/mobile-status-announcement";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
    AccessibilityInfo: { ...web.AccessibilityInfo, announceForAccessibility: jest.fn() },
  };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const globals = globalThis as { __DEV__?: unknown };
const originalDev = globals.__DEV__;
let warn: jest.SpyInstance;

beforeEach(() => {
  globals.__DEV__ = true;
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  Platform.OS = "web";
  globals.__DEV__ = originalDev;
  announce.mockClear();
  warn.mockRestore();
});

describe("StatusText with element children", () => {
  test("on iOS it speaks the explicit announcement, not only the string children", () => {
    Platform.OS = "ios";
    render(
      <StatusText politeness="polite" announcement="Synthetic total 3">
        {"Synthetic total "}
        <Text>3</Text>
      </StatusText>,
    );
    expect(announce.mock.calls).toEqual([["Synthetic total 3"]]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("the announcement does not change the visible text or the live region", () => {
    render(
      <StatusText politeness="assertive" announcement="Synthetic spoken">
        {"Synthetic visible"}
      </StatusText>,
    );
    const message = screen.getByText("Synthetic visible");
    expect(message).toHaveAttribute("aria-live", "assertive");
    expect(message).toHaveAttribute("role", "alert");
  });

  test("in development it warns when element children have no announcement", () => {
    render(
      <StatusText politeness="polite">
        {"Synthetic total "}
        <Text>3</Text>
      </StatusText>,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("announcement");
  });

  test("it does not warn for string children or outside development", () => {
    render(<StatusText politeness="polite">{"Synthetic status"}</StatusText>);
    globals.__DEV__ = false;
    render(
      <StatusText politeness="polite">
        <Text>3</Text>
      </StatusText>,
    );
    expect(warn).not.toHaveBeenCalled();
  });
});

/** @jest-environment jsdom */
// #1277, #1297, #1298, #1299: every FieldOps status message goes through the one shared
// announcement module (WCAG 2.2 SC 4.1.3). Android and web get a live region and a role;
// iOS, which has no live regions, gets one explicit announcement when the message
// appears or changes, and none when it clears.
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StatusText } from "../../apps/fieldops/src/mobile-status-announcement";
import { ToastHost } from "../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2RouteScreen } from "../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2PodScreen } from "../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2StopScreen } from "../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_PREVIEW_STOP } from "../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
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
jest.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [{ granted: false }, async () => ({ granted: false })],
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;

afterEach(() => {
  Platform.OS = "web";
  announce.mockClear();
});

describe("the shared status announcement", () => {
  test("on iOS it announces once when a message appears and when it changes, not when it clears", () => {
    Platform.OS = "ios";
    const view = render(<StatusText politeness="polite">{""}</StatusText>);
    expect(announce).not.toHaveBeenCalled();

    view.rerender(<StatusText politeness="polite">{"Synthetic status one"}</StatusText>);
    view.rerender(<StatusText politeness="polite">{"Synthetic status one"}</StatusText>);
    expect(announce.mock.calls).toEqual([["Synthetic status one"]]);

    view.rerender(<StatusText politeness="polite">{"Synthetic status two"}</StatusText>);
    expect(announce.mock.calls).toEqual([["Synthetic status one"], ["Synthetic status two"]]);

    view.rerender(<StatusText politeness="polite">{""}</StatusText>);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  test.each(["android", "web"])("on %s it leaves the message to the live region", (os) => {
    Platform.OS = os;
    render(<StatusText politeness="polite">{"Synthetic status"}</StatusText>);
    expect(announce).not.toHaveBeenCalled();
  });

  test.each([
    ["polite", "status"],
    ["assertive", "alert"],
  ] as const)("a %s message has a matching live region and the %s role", (politeness, role) => {
    render(<StatusText politeness={politeness}>{"Synthetic message"}</StatusText>);
    const message = screen.getByText("Synthetic message");
    expect(message).toHaveAttribute("aria-live", politeness);
    expect(message).toHaveAttribute("role", role);
  });
});

describe("FieldOps status messages render through it", () => {
  // Every shell toast keeps the alert role (as on main); only danger interrupts.
  test.each([
    ["info", "polite"],
    ["success", "polite"],
    ["warning", "polite"],
    ["danger", "assertive"],
  ] as const)("a %s shell toast is an alert with a %s live region, announced on iOS once", (kind, live) => {
    Platform.OS = "ios";
    const toast = { id: `toast-${kind}`, message: `Synthetic ${kind} toast`, kind };
    const view = render(<ToastHost theme={theme} toast={toast} onDismiss={noop} />);
    view.rerender(<ToastHost theme={theme} toast={toast} onDismiss={noop} />);

    const card = screen.getByRole("alert");
    expect(card).toHaveTextContent(toast.message);
    expect(card).toHaveAttribute("aria-live", live);
    expect(announce.mock.calls).toEqual([[toast.message]]);
  });

  test("a shell toast leaves on time while its screen keeps rendering", () => {
    jest.useFakeTimers();
    try {
      const toast = { id: "toast-timer", message: "Synthetic toast", durationMs: 1000 };
      const dismissed = jest.fn();
      const host = () => <ToastHost theme={theme} toast={toast} onDismiss={() => dismissed()} />;
      const view = render(host());
      for (let step = 0; step < 4; step += 1) {
        act(() => { jest.advanceTimersByTime(300); });
        view.rerender(host());
      }
      expect(dismissed).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("Route announces politely when no stop matches the view", () => {
    Platform.OS = "ios";
    render(
      <MobileV2RouteScreen
        theme={theme}
        activeView={{ id: "all", name: "All stops", emoji: "", builtin: true }}
        views={[]}
        rows={[]}
        totalStops={3}
        searchValue="no such stop"
        density="comfy"
        sortLabel="Smart"
        groupLabel="None"
        filterCount={1}
        dirty={false}
      />,
    );
    const empty = screen.getByText("No stops match this view");
    expect(empty).toHaveAttribute("role", "status");
    expect(empty).toHaveAttribute("aria-live", "polite");
    expect(announce.mock.calls).toEqual([["No stops match this view"]]);
  });

  test.each([
    ["en-SA", EN_STRINGS.pod],
    ["ar-SA", AR_STRINGS.pod],
  ])("the POD capture error is announced on iOS (%s)", async (locale, strings) => {
    Platform.OS = "ios";
    render(
      <MobileV2PodScreen
        theme={theme}
        policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
        locale={locale}
        failSheetOpen={false}
        onCloseFailSheet={noop}
        onExit={noop}
        onCommit={noop}
        onSubmitFail={noop}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: strings.capturePhotoA11y }));
    const error = await screen.findByText(strings.cameraPermissionRequired);
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveAttribute("aria-live", "assertive");
    expect(announce).toHaveBeenCalledWith(strings.cameraPermissionRequired);
  });

  test("the stop action readback is a status message", () => {
    render(
      <MobileV2StopScreen
        theme={theme}
        stop={MOBILE_V2_PREVIEW_STOP}
        locale="en-SA"
        intentReadback={{ status: "synced", eventType: null, eventCount: 1 }}
      />,
    );
    const text = EN_STRINGS.stop.actionLoggedOne.replace("{status}", "synced").replace("{count}", "1");
    expect(screen.getByText(text)).toHaveAttribute("role", "status");
  });

  test("the sign-in error is assertive and its wait text is polite", () => {
    const fs = require("fs");
    const path = require("path");
    const ts = require("typescript");
    const file = path.resolve(__dirname, "../../apps/fieldops/src/mobile-v2-sign-in-screen.tsx");
    const source = ts.createSourceFile("mobile-v2-sign-in-screen.tsx", fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found: Record<string, string> = {};
    const visit = (node: any) => {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "StatusText") {
        const politeness = node.openingElement.attributes.properties
          .find((prop: any) => prop.name?.getText(source) === "politeness")?.initializer?.text;
        found[node.children.map((child: any) => child.getText(source)).join("").trim()] = politeness;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found["{errorMessage}"]).toBe("assertive");
    expect(found["{strings.auth.pleaseWait}"]).toBe("polite");
  });

  test("the dead BootstrapAuthed connectivity banner and unused ConnectivityBanner component stay removed (#1277)", () => {
    const fs = require("fs");
    const path = require("path");
    const appSource = fs.readFileSync(path.resolve(__dirname, "../../apps/fieldops/App.tsx"), "utf8");
    expect(appSource).not.toContain("shouldShowConnectivityBanner");
    expect(appSource).not.toContain("styles.connectivityBanner");
    expect(appSource).not.toMatch(/connectivityBanner(?:Offline|Degraded|Title|Text)?\s*:/);
    expect(
      fs.existsSync(path.resolve(__dirname, "../../apps/fieldops/src/components/ConnectivityBanner.tsx")),
    ).toBe(false);
  });
});

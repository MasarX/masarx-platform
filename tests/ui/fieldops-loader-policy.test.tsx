/** @jest-environment jsdom */
import React from "react";
import { render, screen, within } from "@testing-library/react";
import {
  MOBILE_V2_LOADER_DEFAULT_POLICY,
  parseMobileV2LoaderPolicy,
  resolveEffectiveLoaderAction,
} from "../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"), {
  virtual: true,
});
jest.mock(
  "react-native-svg",
  () => {
    const Stub = () => null;
    return {
      __esModule: true,
      default: Stub,
      Circle: Stub,
      Path: Stub,
      Rect: Stub,
    };
  },
  { virtual: true },
);
jest.mock(
  "expo-camera",
  () => ({
    useCameraPermissions: () => [null, jest.fn()],
  }),
  { virtual: true },
);

function renderLoader(policy: ReturnType<typeof parseMobileV2LoaderPolicy>) {
  return render(
    <MobileV2LoaderScanScreen
      theme={MOBILE_V2_THEMES.light}
      policy={policy}
      mode={policy.defaultMode}
      onChangeMode={jest.fn()}
      activeActionKey={policy.defaultAction}
      onChangeActionKey={jest.fn()}
      contextLabels={{}}
      recentScans={[]}
      onSubmit={jest.fn()}
      onSimulateScan={jest.fn()}
      locale="en"
    />,
  );
}

describe("FieldOps loader policy boundary", () => {
  test("uses the tenant default mode only when it is allowed by tenant scan modes", () => {
    const policy = parseMobileV2LoaderPolicy({
      scan_modes: ["bulk"],
      default_mode: "single",
    });

    expect(policy.scanModes).toEqual(["bulk"]);
    expect(policy.defaultMode).toBe("bulk");
  });

  test("keeps an explicit empty enabled action set empty", () => {
    const policy = parseMobileV2LoaderPolicy({ enabled_actions: [] });

    expect(policy.enabledActions).toEqual([]);
    expect(resolveEffectiveLoaderAction(policy, null)).toBe("");
    renderLoader(policy);
    expect(
      within(
        screen.getByRole("radiogroup", { name: "What you are doing" }),
      ).queryByRole("radio"),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Save scans" })).toBeDisabled();
    expect(
      MOBILE_V2_LOADER_DEFAULT_POLICY.enabledActions.length,
    ).toBeGreaterThan(0);
  });
});

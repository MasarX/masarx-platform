/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react";

import { DEFAULT_MOBILE_PUSH_POLICY } from "../../../apps/fieldops/src/mobile-push-policy";
import { useMobilePushTokenLifecycle } from "../../../apps/fieldops/src/mobile-push-registration";
import {
  listMobileV2DevicePermissions,
  resolveMobileV2PermissionStatus,
} from "../../../apps/fieldops/src/mobile-v2-device-permissions";
import { mobileV2NeedsRoleChoice } from "../../../apps/fieldops/src/mobile-v2-role-gate";
import type { MobileV2ActiveRoleEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { resolveMobileV2ActiveTabOrDefault } from "../../../apps/fieldops/src/mobile-v2-tab-routing";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => ({ __esModule: true, default: () => null }));
jest.mock("expo-camera", () => ({}));
jest.mock("expo-location", () => ({}));

test.each([
  [null, "unknown"],
  [{ granted: true }, "granted"],
  [{ status: "granted" }, "granted"],
  [{ status: "undetermined", canAskAgain: true }, "pending"],
  [{ status: "denied", canAskAgain: true }, "pending"],
  [{ status: "denied", canAskAgain: false }, "denied"],
] as const)("permission reply %j reads as %s", (reply, status) => {
  expect(resolveMobileV2PermissionStatus(reply)).toBe(status);
});

test("the web app does not ask for alerts it never receives", () => {
  expect(listMobileV2DevicePermissions("web")).not.toContain("notifications");
  expect(listMobileV2DevicePermissions("ios")).toContain("notifications");
});

const envelope = (patch: Partial<MobileV2ActiveRoleEnvelope>): MobileV2ActiveRoleEnvelope => ({
  activeRole: "driver", assignedRoles: ["driver", "loader"], switchedAt: "2026-01-01T00:00:00Z", ...patch,
});

test("the role question is only for several roles with no usable saved one", () => {
  expect(mobileV2NeedsRoleChoice(undefined)).toBe(false);
  expect(mobileV2NeedsRoleChoice(envelope({}))).toBe(false);
  expect(mobileV2NeedsRoleChoice(envelope({ switchedAt: null, assignedRoles: ["driver"] }))).toBe(false);
  expect(mobileV2NeedsRoleChoice(envelope({ switchedAt: null }))).toBe(true);
  expect(mobileV2NeedsRoleChoice(envelope({ activeRole: "rider" }))).toBe(true);
});

test("Profile and Settings stay open while More is in the navigation", () => {
  const items = [{ id: "mobile-tasks", defaultHome: true }, { id: "mobile-more" }];
  for (const tab of ["mobile-profile", "mobile-settings"]) {
    expect(resolveMobileV2ActiveTabOrDefault(tab, items)).toBe(tab);
    expect(resolveMobileV2ActiveTabOrDefault(tab, items.slice(0, 1))).toBe("mobile-tasks");
  }
});

test("allowing notifications from the Permissions sheet registers this phone without a restart", async () => {
  let granted = false;
  const adapter = {
    ensureAndroidDefaultChannel: async () => undefined,
    getPermissions: async () => ({ granted }),
    requestPermissions: async () => ({ granted }),
    getExpoPushToken: jest.fn(async () => "ExponentPushToken[synthetic]"),
  };
  const options = {
    enabledSession: true,
    online: true,
    policy: { ...DEFAULT_MOBILE_PUSH_POLICY, enabled: true },
    platform: "ios",
    isDevice: true,
    constants: { expoConfig: { extra: { eas: { projectId: "synthetic-project" } } } },
    loadNotifications: async () => adapter,
  };
  const hook = renderHook(({ retryKey }) => useMobilePushTokenLifecycle({ ...options, retryKey }), {
    initialProps: { retryKey: 0 },
  });
  await waitFor(() => expect(hook.result.current).toBeNull());
  expect(adapter.getExpoPushToken).not.toHaveBeenCalled();
  granted = true;
  hook.rerender({ retryKey: 1 });
  await waitFor(() => expect(hook.result.current).toBe("ExponentPushToken[synthetic]"));
});

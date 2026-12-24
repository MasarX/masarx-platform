import {
  listMobileV2DevicePermissions,
  resolveMobileV2PermissionStatus,
} from "../../../apps/fieldops/src/mobile-v2-device-permissions";
import { mobileV2NeedsRoleChoice } from "../../../apps/fieldops/src/mobile-v2-role-gate";
import type { MobileV2ActiveRoleEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { resolveMobileV2ActiveTabOrDefault } from "../../../apps/fieldops/src/mobile-v2-tab-routing";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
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

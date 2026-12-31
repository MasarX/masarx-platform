// Profile, Settings, Language, Permissions and the first sign-in role question,
// driven through the live V2 shell with a stubbed server.
import React from "react";
import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import { MobileV2NativeShell, type MobileV2NativeShellProps } from "../../apps/fieldops/src/mobile-v2-preview-screen";

const mockStore = new Map<string, string>();
const mockPermission = {
  camera: { get: jest.fn(), request: jest.fn() },
  location: { get: jest.fn(), request: jest.fn() },
};

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });
jest.mock("expo-camera", () => ({
  Camera: {
    getCameraPermissionsAsync: () => mockPermission.camera.get(),
    requestCameraPermissionsAsync: () => mockPermission.camera.request(),
  },
  CameraView: () => null,
  useCameraPermissions: () => [{ granted: false }, jest.fn()],
}), { virtual: true });
jest.mock("expo-location", () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: () => mockPermission.location.get(),
  requestForegroundPermissionsAsync: () => mockPermission.location.request(),
  getCurrentPositionAsync: async () => null,
  getLastKnownPositionAsync: async () => null,
}), { virtual: true });
jest.mock("expo-device", () => ({ isDevice: false }), { virtual: true });
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }), { virtual: true });
jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "9.8.7" } } }), { virtual: true });
jest.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async () => "a".repeat(64),
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
}), { virtual: true });
jest.mock("expo-network", () => ({
  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
  addNetworkStateListener: () => ({ remove: () => undefined }),
}), { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
jest.mock("../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
jest.mock("../../apps/fieldops/src/mobile-storage", () => ({
  createFieldOpsStorage: () => ({
    getItem: async (key: string) => mockStore.get(key) ?? null,
    setItem: async (key: string, value: string) => { mockStore.set(key, value); },
    removeItem: async (key: string) => { mockStore.delete(key); },
  }),
}));

const EN = EN_STRINGS;
const AR = AR_STRINGS;

const onboarding = {
  documents: [
    { doc_id: "d1", doc_key: "idDoc", status: "approved", state: "approved", decision_log_id: "l1" },
    { doc_id: "d2", doc_key: "licenseDoc", status: "uploaded", state: "uploaded", decision_log_id: "l2" },
  ],
  latest_vehicle: { vehicle_id: "v1", plate: "TEST 1234", vin: "VIN", year: "2024", model: "Sample van", status: "uploaded", state: "uploaded", decision_log_id: "l3" },
  policy: {},
  requirements: {},
};

function serverData(): Record<string, unknown> {
  return {
    ui_navigation_v1: {
      sections: [{
        id: "operations",
        label: "Operations",
        items: [["tasks", "Tasks"], ["route", "Route"], ["more", "More"]].map(([path, label]) => ({
          id: `mobile-${path}`, href: `/mobile/${path}`, label, capability: "tasks.read",
        })),
      }],
    },
    auth_get_active_role_v1: { active_role: "driver", assigned_roles: ["driver"], switched_at: "2026-01-01T00:00:00Z" },
    resolve_fieldops_tasks_v1: [],
    resolve_fieldops_tasks_v2: [],
    resolve_fieldops_profile_v1: { name: "Sample Driver", badge: "DRV-TEST01" },
    resolve_fieldops_onboarding_readback_v1: onboarding,
    resolve_fieldops_eor_v1: { summary: { delivered: 3, failed: 1, total: 5 }, checklist: [] },
  };
}

let data = serverData();
const rpc = jest.fn();
let queryClient: QueryClient;

function renderShell() {
  const client = { rpc, schema: () => ({ rpc }), auth: { signOut: jest.fn(async () => ({ error: null })) } };
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  return render(
    <MobileV2NativeShell
      announcementScope="org-1:user-1"
      timeZone="Asia/Riyadh"
      supabase={client as unknown as MobileV2NativeShellProps["supabase"]}
      activeRole="driver"
      queryClient={queryClient}
      localStores={{ outboxStore: { clear: jest.fn() }, cacheStore: { clear: jest.fn() }, appQueryClient: { clear: jest.fn() } } as unknown as MobileV2NativeShellProps["localStores"]}
    />,
  );
}

async function openMore() {
  fireEvent.click(await screen.findByRole("tab", { name: "More" }));
}

beforeEach(() => {
  data = serverData();
  mockStore.clear();
  for (const permission of Object.values(mockPermission)) {
    permission.get.mockReset().mockResolvedValue({ status: "undetermined", granted: false, canAskAgain: true });
    permission.request.mockReset().mockResolvedValue({ status: "granted", granted: true, canAskAgain: true });
  }
  rpc.mockReset().mockImplementation(async (name: string) => ({ data: data[name] ?? null, error: null }));
});

afterEach(() => {
  queryClient.clear();
  jest.restoreAllMocks();
});

test.each(["en-SA", "ar-SA"])("FieldOps shows targeted maintenance in %s until acknowledged", async (locale) => {
  mockStore.set("mobile.v2.locale", locale);
  const strings = locale === "ar-SA" ? AR.shell : EN.shell;
  const title = locale === "ar-SA" ? "صيانة" : "Maintenance";
  const body = locale === "ar-SA" ? "التفاصيل" : "Planned downtime";
  data.ui_active_announcements_v1 = [{
    id: "window", kind: "maintenance", requires_ack: true, title_en: "Maintenance",
    title_ar: "صيانة", body_en: "Planned downtime", body_ar: "التفاصيل",
  }];
  renderShell();
  expect(await screen.findByText(title)).toBeVisible();
  expect(rpc).toHaveBeenCalledWith("ui_active_announcements_v1", { p_product: "fieldops" });
  expect(screen.queryByText(body)).toBeNull();
  fireEvent.click(screen.getByText(strings.showDetails));
  expect(screen.getByText(body)).toBeVisible();
  data.ui_active_announcements_v1 = [];
  fireEvent.click(screen.getByText(strings.acknowledge));
  await waitFor(() => expect(screen.queryByTestId("fieldops-announcement-banners")).toBeNull());
  expect(rpc).toHaveBeenCalledWith("ui_announcement_acknowledge_v1", { p_id: "window", p_kind: "maintenance" });
});

test("Profile opens from More with only what the server returned, and Back returns to More", async () => {
  renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-profile"));

  expect(await screen.findByText("Sample Driver")).toBeInTheDocument();
  expect(screen.getByText("DRV-TEST01")).toBeInTheDocument();
  expect(await screen.findByText("TEST 1234")).toBeInTheDocument();
  expect(screen.getByText(EN.profileScreen.docStatus.approved)).toBeInTheDocument();
  expect(await screen.findByText(EN.profileScreen.statDelivered)).toBeInTheDocument();
  // One document still waits for review, and the server returns none of these.
  for (const absent of [
    EN.profileScreen.kycVerified, EN.profileScreen.editProfile, EN.profileScreen.myId, EN.profileScreen.statOnTime,
    EN.profileScreen.mobileLabel, EN.profileScreen.bankPayoutsLabel, EN.profileScreen.securityLabel,
    EN.profileScreen.notificationsLabel, EN.profileScreen.walletLabel, EN.profileScreen.helpSupportTitle,
  ]) {
    expect(screen.queryByText(absent)).toBeNull();
  }

  fireEvent.click(screen.getByRole("button", { name: EN.shell.back }));
  expect(await screen.findByTestId("mobile-v2-more-open-profile")).toBeInTheDocument();
});

test("a document opened from Profile goes back to Profile", async () => {
  renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-profile"));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${EN.profileScreen.updateVehicleA11y}`) }));
  await waitFor(() => expect(screen.queryByText(EN.profileScreen.accountAppHeading)).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: EN.shell.back }));
  expect(await screen.findByText(EN.profileScreen.accountAppHeading)).toBeInTheDocument();
});

test("a failed documents read offers a retry instead of empty documents", async () => {
  let fail = true;
  rpc.mockImplementation(async (name: string) => name === "resolve_fieldops_onboarding_readback_v1" && fail
    ? { data: null, error: { message: "offline" } }
    : { data: data[name] ?? null, error: null });
  renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-profile"));
  const retry = await screen.findByRole("button", { name: EN.profileScreen.documentsRetry });
  expect(screen.queryByText(EN.profileScreen.identityDocsHeading)).toBeNull();
  fail = false;
  fireEvent.click(retry);
  expect(await screen.findByText("TEST 1234")).toBeInTheDocument();
});

test("Language switches the whole app to Arabic, turns it right to left and is kept", async () => {
  const view = renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-settings"));
  expect(await screen.findByText("Version 9.8.7")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: EN.settingsScreen.languageA11y }));
  fireEvent.click(await screen.findByRole("button", { name: EN.switchLangSheet.selectLanguageA11y.replace("{language}", "Arabic") }));

  expect(await screen.findByText(AR.settingsScreen.sectionLook)).toBeInTheDocument();
  expect(document.documentElement.dir).toBe("rtl");
  expect(mockStore.get("mobile.v2.locale")).toBe("ar-SA");

  view.unmount();
  queryClient.clear();
  renderShell();
  expect(await screen.findByRole("button", { name: AR.shell.openMenu })).toBeInTheDocument();
  expect(document.documentElement.dir).toBe("rtl");
});

test("Settings changes the theme and spacing and asks before signing out", async () => {
  renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-settings"));
  fireEvent.click(await screen.findByTestId("mobile-v2-theme-option-light"));
  fireEvent.click(screen.getByTestId("mobile-v2-density-option-compact"));
  expect(mockStore.get("mobile.v2.theme")).toBe("light");
  expect(mockStore.get("mobile.v2.density")).toBe("compact");
  // Nothing behind these yet, so they are not offered.
  for (const absent of [EN.settingsScreen.notificationsLabel, EN.settingsScreen.takeBreakLabel, EN.settingsScreen.dispatchChatLabel, EN.settingsScreen.helpArticlesLabel]) {
    expect(screen.queryByText(absent)).toBeNull();
  }
  const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
  fireEvent.click(screen.getByRole("button", { name: EN.settingsScreen.signOutA11y }));
  expect(confirm).toHaveBeenCalledTimes(1);
});

test("Permissions shows the live status, asks the phone, and never asks again once blocked", async () => {
  mockPermission.location.get.mockResolvedValue({ status: "denied", granted: false, canAskAgain: false });
  renderShell();
  await openMore();
  fireEvent.click(await screen.findByTestId("mobile-v2-more-open-settings"));
  expect(await screen.findByText("0 of 2 allowed")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: EN.settingsScreen.permissionsA11y }));

  const camera = await screen.findByRole("button", { name: `Camera permission · ${EN.permissionsSheet.statusPending}` });
  await act(async () => { fireEvent.click(camera); });
  expect(mockPermission.camera.request).toHaveBeenCalledTimes(1);
  expect(await screen.findByLabelText(`Camera permission · ${EN.permissionsSheet.statusGranted}`)).toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: `Location permission · ${EN.permissionsSheet.statusDenied}` }));
  });
  expect(mockPermission.location.request).not.toHaveBeenCalled();
  expect(await screen.findByText(EN.permissionsSheet.settingsUnavailable)).toBeInTheDocument();
});

describe("first sign-in with several roles", () => {
  test("asks for the role, saves it on the server and then opens the app", async () => {
    data.auth_get_active_role_v1 = { active_role: null, assigned_roles: ["driver", "rider"], switched_at: null };
    rpc.mockImplementation(async (name: string, args?: { p_role_key?: string }) => {
      if (name === "auth_set_active_role_v1") {
        data.auth_get_active_role_v1 = { active_role: args?.p_role_key, assigned_roles: ["driver", "rider"], switched_at: "2026-01-01T00:00:00Z" };
        return { data: { ok: true, active_role: args?.p_role_key }, error: null };
      }
      return { data: data[name] ?? null, error: null };
    });
    renderShell();
    expect(await screen.findByText(EN.roleSelectScreen.headingMulti)).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "More" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /^Rider/ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue as Rider" }));
    expect(await screen.findByRole("tab", { name: "More" })).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith("auth_set_active_role_v1", { p_role_key: "rider" });
    await waitFor(() => expect(screen.queryByText(EN.roleSelectScreen.headingMulti)).toBeNull());
  });

  test("a refused choice keeps the question open with the reason and a way out", async () => {
    data.auth_get_active_role_v1 = { active_role: null, assigned_roles: ["driver", "rider"], switched_at: null };
    rpc.mockImplementation(async (name: string) => name === "auth_set_active_role_v1"
      ? { data: null, error: { message: "server text" } }
      : { data: data[name] ?? null, error: null });
    renderShell();
    fireEvent.click(await screen.findByRole("radio", { name: /^Driver/ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue as Driver" }));
    expect((await screen.findAllByText(EN.more.roleSwitchFailed)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/server text/)).toBeNull();
    expect(screen.getByRole("button", { name: EN.more.signOut })).toBeInTheDocument();
  });

  test("does not ask again once the server holds a role", async () => {
    data.auth_get_active_role_v1 = { active_role: "driver", assigned_roles: ["driver", "rider"], switched_at: "2026-01-01T00:00:00Z" };
    renderShell();
    await openMore();
    expect(await screen.findByRole("button", { name: "Switch to Rider" })).toBeInTheDocument();
    expect(screen.queryByText(EN.roleSelectScreen.headingMulti)).toBeNull();
  });
});

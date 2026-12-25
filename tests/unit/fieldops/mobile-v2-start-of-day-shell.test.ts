/** @jest-environment jsdom */
// Start of day in the live driver shell: the vehicle and safety checks come from
// the policy, block the gate until ticked, and reach the server with the pass.
// Synthetic ids only.

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2MoreScreenProps } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import type { MobileV2PreShiftChecklistScreenProps } from "../../../apps/fieldops/src/mobile-v2-pre-shift-checklist-screen";
import type { MobileV2PreShiftGateScreenProps } from "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";
const gateModule = "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";
const checklistModule = "../../../apps/fieldops/src/mobile-v2-pre-shift-checklist-screen";
const moreModule = "../../../apps/fieldops/src/mobile-v2-more-screen";

const DEVICE = "00000000-0000-4000-8000-000000000905";
const SHIFT = "11111111-2222-4333-8444-000000000905";
const DECISION = "aaaaaaaa-bbbb-4ccc-8ddd-000000000905";

type AnyElement = React.ReactElement<Record<string, unknown>>;
type Render = (props: unknown) => AnyElement;
type ShellProps = {
  readonly tabs: { readonly onPressTab: (item: { readonly id: string; readonly label: string }) => void };
  readonly children?: React.ReactNode;
};

const mockStored = new Map<string, string>();
const mockTrees: AnyElement[] = [];
let mockLocale: "en-SA" | "ar-SA" | "ar-AE" = "en-SA";
const mockStorage = {
  getItem: async (key: string) => mockStored.get(key) ?? null,
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
};

const mockNative = () => ({
  ActivityIndicator: "ActivityIndicator",
  Animated: { View: "AnimatedView", Value: class {}, timing: () => ({ start: () => undefined }) },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  Easing: { out: () => 0, cubic: 0 },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35, select: (options: { readonly default?: unknown }) => options.default },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }), () => jest.requireActual("react"));
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  const paths = [dirname(require.resolve(previewModule))];
  for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
  jest.doMock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
  }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
    stopBackgroundLocationTracking: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => mockStorage,
  }));
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES: themes } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    function CaptureScreen({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected a body component inside MobileV2ThemeProvider");
      }
      let rendered = (body.type as Render)(body.props);
      if (React.isValidElement(rendered) && typeof rendered.type === "function") {
        rendered = (rendered.type as Render)(rendered.props);
      }
      mockTrees.push(rendered);
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const direction = mockLocale.startsWith("ar") ? "rtl" : "ltr";
        const value = {
          isHydrated: true,
          themeKey: "hivis" as const,
          theme: themes.hivis,
          prefs: { ...prefs, locale: mockLocale, direction },
          locale: mockLocale,
          direction,
          density: prefs.density,
          setTheme: () => undefined,
          setLocale: () => undefined,
          setDensity: () => undefined,
          reload: async () => undefined,
        };
        return React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CaptureScreen, null, children),
        );
      },
    };
  });
});

function latestTree(): AnyElement {
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  return tree;
}

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const shell = React.Children.toArray(latestTree().props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

/** Props of the screen component currently rendered inside the shell body. */
function screenProps<T>(module: object, name: string): T {
  const type = (module as Record<string, unknown>)[name];
  const find = (node: React.ReactNode): AnyElement | null => {
    for (const child of React.Children.toArray(node)) {
      if (!React.isValidElement<Record<string, unknown>>(child)) continue;
      if (child.type === type) return child;
      const nested = find(child.props.children as React.ReactNode);
      if (nested !== null) return nested;
    }
    return null;
  };
  const found = find(latestShell().children);
  if (found === null) throw new Error(`Expected ${name}`);
  return found.props as unknown as T;
}
const gate = () => screenProps<MobileV2PreShiftGateScreenProps>(require(gateModule) as object, "MobileV2PreShiftGateScreen");
const checklist = () =>
  screenProps<MobileV2PreShiftChecklistScreenProps>(require(checklistModule) as object, "MobileV2PreShiftChecklistScreen");
const more = () => screenProps<MobileV2MoreScreenProps>(require(moreModule) as object, "MobileV2MoreScreen");

function mountShell(options: { readonly healthAttestation?: boolean; readonly openShift?: boolean } = {}): jest.Mock {
  mockTrees.length = 0;
  mockStored.clear();
  mockStored.set(MOBILE_V2_DEVICE_ID_STORAGE_KEY, DEVICE);
  if (options.openShift !== false) {
    mockStored.set(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY, JSON.stringify({ opsSessionId: SHIFT, openedAt: null }));
  }
  let pass: Record<string, unknown> | null = null;
  const sessionRow = {
    id: SHIFT, session_type: "driver_shift", status: "open", device_id: DEVICE, opened_at: null, closed_at: null, version: 1,
  };
  const apiRpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === "resolve_fieldops_onboarding_readback_v1") {
      return {
        data: {
          active_role: "driver",
          documents: [],
          latest_pre_shift: pass,
          policy: {
            health_attestation: options.healthAttestation !== false,
            required_documents: [],
            checklist_items: [
              { id: "fuel", label: "Fuel above a quarter tank", label_ar: "الوقود فوق ربع الخزان", sub: "Or refuel first" },
              { id: "tires", label: "Tires OK", sub: "" },
            ],
          },
          requirements: {
            docs_complete: true, vehicle_submitted: true, vehicle_photos_submitted: true,
            cleaning_attested: true, pre_shift_cleared: pass !== null,
          },
        },
        error: null,
      };
    }
    if (name === "pass_fieldops_pre_shift_gate_v2") {
      pass = {
        pass_id: DECISION, shift_id: args.p_shift_id, health_ok: true, state: "cleared", decision_log_id: DECISION,
      };
      return {
        data: { ok: true, ...pass, checked_item_ids: [...(args.p_checked_item_ids as string[])].sort() },
        error: null,
      };
    }
    if (name === "read_driver_shift_session_v1") return { data: sessionRow, error: null };
    return { data: null, error: null };
  });
  const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const rpc = jest.fn(async (name: string, args: Record<string, unknown>) =>
    name === "resolve_mobile_attestation_policy" ? { data: [], error: null } : apiRpc(name, args));
  render(React.createElement(MobileV2NativeShell, {
    supabase: { rpc, schema: () => ({ rpc: apiRpc }) } as unknown as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
    activeRole: "driver",
    deviceId: DEVICE,
    timeZone: "UTC",
    localStores: {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: { clear: jest.fn() },
    },
  }));
  return apiRpc;
}

const open = (id: string): void => act(() => latestShell().tabs.onPressTab({ id, label: id }));
const blockerIds = (): string[] => gate().blockers.map((blocker) => blocker.id);

test("the driver ticks the policy checks, and the pass carries exactly those ticks", async () => {
  mockLocale = "ar-SA";
  const apiRpc = mountShell();
  open("mobile-pre-shift");
  await waitFor(() => expect(blockerIds()).toEqual(["checklist", "health"]));

  act(() => gate().onOpenBlocker(gate().blockers[0]!));
  expect(checklist().items.map((item) => item.label)).toEqual(["الوقود فوق ربع الخزان", "Tires OK"]);
  expect(checklist().checkedIds).toEqual([]);
  act(() => checklist().onToggle("tires"));
  act(() => checklist().onToggle("fuel"));
  act(() => checklist().onConfirm());
  expect(blockerIds()).toEqual(["health"]);

  act(() => gate().onToggleHealth(true));
  expect(gate().nextStep).toBeUndefined();
  act(() => gate().onStart());
  await waitFor(() => expect(gate().latestReadback?.state).toBe("cleared"));
  const [, args] = apiRpc.mock.calls.find(([name]) => name === "pass_fieldops_pre_shift_gate_v2")!;
  expect(args).toMatchObject({ p_shift_id: SHIFT, p_health_ok: true, p_checked_item_ids: ["fuel", "tires"] });
  expect(gate().readbackError).toBeNull();

  // The cleared gate leads on instead of offering the same button again.
  act(() => gate().nextStep!.onPress());
  expect(() => gate()).toThrow("Expected MobileV2PreShiftGateScreen");
});

test("a policy without the health question sends no invented answer", async () => {
  mockLocale = "en-SA";
  const apiRpc = mountShell({ healthAttestation: false });
  open("mobile-pre-shift");
  await waitFor(() => expect(blockerIds()).toEqual(["checklist"]));
  act(() => gate().onOpenBlocker(gate().blockers[0]!));
  act(() => checklist().onToggle("fuel"));
  act(() => checklist().onToggle("tires"));
  act(() => checklist().onConfirm());
  act(() => gate().onStart());
  await waitFor(() => expect(gate().latestReadback?.state).toBe("cleared"));
  expect(apiRpc.mock.calls.find(([name]) => name === "pass_fieldops_pre_shift_gate_v2")![1].p_health_ok).toBeNull();
});

test("a driver with no route yet can open the shift the gate clears against", async () => {
  mockLocale = "en-SA";
  mountShell({ openShift: false });
  open("mobile-pre-shift");
  await waitFor(() => expect(blockerIds()).toEqual(["shift", "checklist", "health"]));
  open("mobile-more");
  await waitFor(() => expect(more().driverShift).toBeDefined());
  expect(more().driverShift?.readinessLabel ?? null).toBeNull();
});

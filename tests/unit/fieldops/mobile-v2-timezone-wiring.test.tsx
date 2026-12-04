/** @jest-environment jsdom */
import { dirname } from "node:path";
import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";

import type { MobileV2NativeShellProps } from "../../../apps/fieldops/src/mobile-v2-preview-screen";
import type { ScreenShellProps } from "../../../apps/fieldops/src/mobile-v2-shell";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const navigationItems = [
  ["tasks", "Tasks", "tasks.read"],
  ["more", "More", "tasks.read"],
  ["cod-ledger", "COD Ledger", "cash_drop.write"],
  ["eor", "End of Route", "tasks.read"],
  ["route", "Route", "tasks.read"],
  ["today", "Today", "tasks.read"],
] as const;

const rpcData: Record<string, unknown> = {
  ui_navigation_v1: {
    sections: [{
      id: "operations",
      label: "Operations",
      items: navigationItems.map(([path, label, capability]) => ({
        id: `mobile-${path}`, href: `/mobile/${path}`, label, capability,
      })),
    }],
  },
  resolve_fieldops_tasks_v1: [{
    task_id: "stop:test-stop",
    title: "Sample stop",
    route: "/mobile/stop/test-stop",
    urgency: "now",
    eta_iso: "2026-05-17T21:15:00Z",
    meta: { route_run_id: "test-route", sequence_order: 1, route_stop_status: "pending" },
  }],
  resolve_fieldops_cash_drop_v1: {
    expected_sar: 15,
    safe_location: "Sample cash desk",
    latest_drop: {
      decision_log_id: "test-handoff", state: "balanced", expected_sar: 15, actual_sar: 15, currency: "SAR",
      submitted_at: "2026-05-17T19:25:00Z",
    },
  },
  resolve_fieldops_eor_v1: {
    summary: { delivered: 0, failed: 0, returned: 0, attempted: 0, kms: 0, hours: 0, cod: 0 },
    checklist: [],
    last_recon: {
      decision_log_id: "test-recon", state: "clean", parcels_count: 1, mismatch_count: 0,
      cash_declared: 15, cash_counted: 15, cash_variance: 0, wallet_status: "synced",
      cash_by_currency: [{ currency: "SAR", declared: 15, counted: 15 }],
      submitted_at: "2026-05-17T20:35:00Z",
    },
  },
};

beforeAll(() => {
  const paths = [dirname(require.resolve(previewModule))];
  jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  const native = () => jest.requireActual("react-native-web");
  jest.doMock("react-native", native);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), native);
  } catch {
    // The module-name mock covers hoisted installs.
  }
  for (const name of ["expo-camera", "expo-device", "expo-location", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock(require.resolve("expo-status-bar", { paths }), () => ({ StatusBar: () => null }));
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
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-shell", () => ({
    ...jest.requireActual("../../../apps/fieldops/src/mobile-v2-shell"),
    ScreenShell: ({ children, onMenu }: ScreenShellProps) => (
      <>
        <button type="button" onClick={onMenu}>Open menu</button>
        {children}
      </>
    ),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-rpc-hooks", () => {
    const actual = jest.requireActual<typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks")>(
      "../../../apps/fieldops/src/mobile-v2-rpc-hooks",
    );
    return {
      ...actual,
      useFieldopsPolicy<T>(options: Parameters<typeof actual.useFieldopsPolicy<T>>[0]) {
        const result = actual.useFieldopsPolicy(options);
        return options.category === "map_policy"
          ? { ...result, data: options.fallback, isLoading: false, isError: false, error: null }
          : result;
      },
    };
  });
});

async function openScreen(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Open menu", exact: true }));
  fireEvent.click(await screen.findByRole("link", { name: label, exact: true }));
}

test("the FieldOps shell carries the organization zone into route, today and closeout clocks", async () => {
  const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const rpc = async (name: string) => ({ data: rpcData[name] ?? null, error: null });
  const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2NativeShellProps["supabase"];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const localStores = {
    outboxStore: { clear: jest.fn() },
    cacheStore: { clear: jest.fn() },
    appQueryClient: queryClient,
  };

  jest.useFakeTimers({ now: new Date("2026-05-17T18:00:00Z") });
  try {
    const view = render(
      <MobileV2NativeShell supabase={supabase} queryClient={queryClient} localStores={localStores} timeZone="Asia/Riyadh" />,
    );
    try {
      await openScreen("More");
      await screen.findByText("Driver shift");
      await openScreen("COD Ledger");
      await screen.findByText("Decision test-han saved 10:25 PM");
      await openScreen("End of Route");
      await screen.findByText("Clean · 11:35 PM");
      await openScreen("Route");
      await screen.findByText("12:15 AM");
      await openScreen("Today");
      const etaLabel = await screen.findByText("ETA finish");
      expect(within(etaLabel.parentElement!).getByText("12:15 AM")).toBeTruthy();
    } finally {
      view.unmount();
      queryClient.clear();
    }
  } finally {
    jest.useRealTimers();
  }
});

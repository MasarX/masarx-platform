/** @jest-environment jsdom */
import { dirname } from "node:path";
import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";

import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2NativeShellProps } from "../../../apps/fieldops/src/mobile-v2-preview-screen";
import type { MobileV2OutboxDrainBundle } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { ScreenShellProps } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const inboxModule = "../../../apps/fieldops/src/mobile-v2-inbox-screen";

const NOW = new Date("2026-05-17T22:30:00Z");
const SYNTHETIC_DEVICE_ID = "00000000-0000-4000-8000-000000001853";
const SYNTHETIC_SHIFT = JSON.stringify({
  opsSessionId: "00000000-0000-4000-8000-000000001854",
  openedAt: "2026-05-17T21:15:00Z",
});

const navigationItems = [
  ["tasks", "Tasks", "tasks.read"],
  ["more", "More", "tasks.read"],
  ["cod-ledger", "COD Ledger", "cash_drop.write"],
  ["eor", "End of Route", "tasks.read"],
  ["route", "Route", "tasks.read"],
  ["today", "Today", "tasks.read"],
  ["lookup", "Lookup", "tasks.read"],
  ["supervisor-today", "Approvals", "tasks.read"],
] as const;

const taskRows = [
  {
    task_id: "stop:test-stop",
    title: "Sample stop",
    route: "/mobile/stop/test-stop",
    urgency: "now",
    eta_iso: "2026-05-17T21:15:00Z",
    meta: {
      route_run_id: "test-route",
      sequence_order: 1,
      route_stop_status: "pending",
    },
  },
];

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
  resolve_fieldops_tasks_v1: taskRows,
  resolve_fieldops_tasks_v2: taskRows,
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
  resolve_fieldops_lookup_v1: {
    records: [],
    recent: [
      { wb: "WB-1853-A", customer: "Sample A", stage: "Delivered", atIso: "2026-05-10T22:30:00Z" },
      { wb: "WB-1853-B", customer: "Sample B", stage: "Delivered", atIso: "2026-05-10T01:30:00Z" },
    ],
  },
  resolve_fieldops_supervisor_queue_v1: {
    supervisor_name: "Sample Supervisor",
    can_decide: false,
    queue: [
      { id: "sup-1", kind: "incident", driver: "Driver A", ref: "REF-1", atMs: Date.parse("2026-05-10T22:30:00Z"), detail: "Detail A" },
      { id: "sup-2", kind: "incident", driver: "Driver B", ref: "REF-2", atMs: Date.parse("2026-05-10T01:30:00Z"), detail: "Detail B" },
    ],
  },
};

const mockedSpecifiers: string[] = [];

beforeAll(() => {
  const paths = [dirname(require.resolve(previewModule))];
  const mockFieldopsModule = (specifier: string, factory: () => unknown) => {
    const resolvedPaths = new Set<string>();
    for (const candidatePaths of [paths, undefined]) {
      try {
        const resolved = require.resolve(specifier, candidatePaths ? { paths: candidatePaths } : undefined);
        resolvedPaths.add(resolved);
      } catch {
        // Package is not installed at this resolution root.
      }
    }
    if (resolvedPaths.size > 0) {
      for (const resolved of resolvedPaths) {
        jest.doMock(resolved, factory);
        mockedSpecifiers.push(resolved);
      }
    } else {
      jest.doMock(specifier, factory, { virtual: true });
      mockedSpecifiers.push(specifier);
    }
  };
  jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  try {
    const fieldopsRn = require.resolve("react-native", { paths });
    if (fieldopsRn !== require.resolve("react-native")) {
      jest.doMock(fieldopsRn, () => jest.requireActual("react-native-web"));
      mockedSpecifiers.push(fieldopsRn);
    }
  } catch {
    // The top-level jest.mock("react-native", ...) covers hoisted installs.
  }
  mockFieldopsModule("expo-camera", () => ({
    CameraView: () => null,
    useCameraPermissions: () => [{ granted: false }, jest.fn()],
  }));
  mockFieldopsModule("react-native-svg", () => {
    const Shape = () => null;
    return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
  });
  mockFieldopsModule("expo-device", () => ({ isDevice: false }));
  mockFieldopsModule("expo-location", () => ({
    Accuracy: { Balanced: 3 },
    getForegroundPermissionsAsync: jest.fn(async () => ({ status: "denied" })),
    requestForegroundPermissionsAsync: jest.fn(async () => ({ status: "denied" })),
    getCurrentPositionAsync: jest.fn(async () => null),
    getLastKnownPositionAsync: jest.fn(async () => null),
  }));
  mockFieldopsModule("expo-status-bar", () => ({ StatusBar: () => null }));
  mockFieldopsModule("expo-constants", () => ({ __esModule: true, default: {} }));
  mockFieldopsModule("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
    randomUUID: () => "00000000-0000-4000-8000-000000001855",
  }));
  mockFieldopsModule("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  mockFieldopsModule("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({
      getItem: async (key: string) =>
        key === MOBILE_V2_DEVICE_ID_STORAGE_KEY
          ? SYNTHETIC_DEVICE_ID
          : key === MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY
            ? SYNTHETIC_SHIFT
            : null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }),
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

afterAll(() => {
  for (const specifier of mockedSpecifiers) {
    jest.dontMock(specifier);
  }
});

async function openScreen(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Open menu", exact: true }));
  fireEvent.click(await screen.findByRole("link", { name: label, exact: true }));
}

// Hand-written expected literals for two non-UTC IANA zones.
// Dropping any hand-off to UTC yields May 17 9:15 PM, May 10, 7:25 PM, 8:35 PM, and 9:15 PM, failing both cases.
test.each([
  {
    timeZone: "Asia/Riyadh",
    shiftText: "Shift active since May 18, 2026, 12:15 AM",
    handoffText: "Decision test-han saved 10:25 PM",
    reconText: "Clean · 11:35 PM",
    etaText: "12:15 AM",
    zonedDateText: "May 11, 2026",
  },
  {
    timeZone: "America/New_York",
    shiftText: "Shift active since May 17, 2026, 5:15 PM",
    handoffText: "Decision test-han saved 3:25 PM",
    reconText: "Clean · 4:35 PM",
    etaText: "5:15 PM",
    zonedDateText: "May 9, 2026",
  },
])(
  "the FieldOps shell carries $timeZone through PreviewBody into every clock and zoned-date screen",
  async ({ timeZone, shiftText, handoffText, reconText, etaText, zonedDateText }) => {
    const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const rpc = async (name: string) => ({ data: rpcData[name] ?? null, error: null });
    const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2NativeShellProps["supabase"];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const localStores = {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: queryClient,
    };
    const outbox: MobileV2OutboxDrainBundle = {
      enqueue: jest.fn(async () => undefined),
      sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })),
      countPending: async () => 2,
      list: async () => [
        { id: "ob-1", rpc: "submit_fieldops_pod_v1", status: "queued", created_at: "2026-05-10T22:30:00Z" },
        { id: "ob-2", rpc: "submit_fieldops_incident_v1", status: "queued", created_at: "2026-05-10T01:30:00Z" },
      ],
    };

    jest.useFakeTimers({
      now: NOW,
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
    });
    try {
      const view = render(
        <MobileV2NativeShell
          supabase={supabase}
          queryClient={queryClient}
          localStores={localStores}
          outbox={outbox}
          timeZone={timeZone}
        />,
      );
      try {
        await openScreen("More");
        await screen.findByText(shiftText);
        await screen.findByText(zonedDateText);

        await openScreen("COD Ledger");
        await screen.findByText(handoffText);

        await openScreen("End of Route");
        await screen.findByText(reconText);

        await openScreen("Route");
        await screen.findByText(etaText);

        await openScreen("Today");
        const etaLabel = await screen.findByText("ETA finish");
        expect(within(etaLabel.parentElement!).getByText(etaText)).toBeTruthy();

        await openScreen("Lookup");
        await screen.findByText(zonedDateText);

        await openScreen("Approvals");
        expect((await screen.findAllByText(zonedDateText)).length).toBeGreaterThan(0);
      } finally {
        view.unmount();
        queryClient.clear();
      }
    } finally {
      jest.useRealTimers();
    }
  },
);

test.each([
  { timeZone: "Asia/Riyadh", chatTime: "09:05 AM", notifDate: "May 11, 2026" },
  { timeZone: "America/New_York", chatTime: "02:05 AM", notifDate: "May 9, 2026" },
])("MobileV2InboxScreen carries $timeZone into chat times and notification dates", ({ timeZone, chatTime, notifDate }) => {
  const { MobileV2InboxScreen } = require(inboxModule) as typeof import("../../../apps/fieldops/src/mobile-v2-inbox-screen");
  const notifications = [
    { id: "n1", category: "sla" as const, title: "Sample notice", body: "Detail A", atMs: Date.parse("2026-05-10T22:30:00Z"), read: false },
    { id: "n2", category: "route" as const, title: "Earlier notice", body: "Detail B", atMs: Date.parse("2026-05-10T01:30:00Z"), read: true },
  ];
  const chat = [
    { id: "m1", who: "dispatch" as const, body: "Sample message", atMs: Date.parse("2026-05-17T06:05:00Z"), pending: false },
  ];

  jest.useFakeTimers({
    now: NOW,
    doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
  });
  try {
    const chatView = render(
      <MobileV2InboxScreen
        theme={MOBILE_V2_THEMES.light}
        locale="en"
        timeZone={timeZone}
        activeTab="chat"
        notifications={notifications}
        chat={chat}
        chatOnline
        chatQuickReplies={[]}
      />,
    );
    try {
      expect(screen.getByText(chatTime)).toBeTruthy();
    } finally {
      chatView.unmount();
    }

    const notifView = render(
      <MobileV2InboxScreen
        theme={MOBILE_V2_THEMES.light}
        locale="en"
        timeZone={timeZone}
        activeTab="notif"
        notifications={notifications}
        chat={chat}
        chatOnline
        chatQuickReplies={[]}
      />,
    );
    try {
      expect(screen.getByText(notifDate)).toBeTruthy();
    } finally {
      notifView.unmount();
    }
  } finally {
    jest.useRealTimers();
  }
});

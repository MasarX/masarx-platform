/** @jest-environment jsdom */
// Regression tests for the FieldOps live-QA residuals:
// - Residual #1: local outbox read queries (queueCountQuery, outboxRowsQuery,
//   deadOutboxQuery) stay active while offline via networkMode: "always" and
//   immediately reflect newly queued local outbox rows.
// - Residual #3: supervisor mount and reload fire zero unauthorized calls to
//   list_lookup_values_v1, resolve_mobile_support_policy_v1, or
//   read_fieldops_inbox_v1 while waiting for auth_get_active_role_v1 or after
//   settling to supervisor.
import { dirname } from "node:path";
import * as React from "react";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";

import type { MobileV2NativeShellProps } from "../../../apps/fieldops/src/mobile-v2-preview-screen";
import {
  buildMobileV2QueryClientOptions,
  type MobileV2OutboxDrainBundle,
  type MobileV2OutboxEntryView,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { ScreenShellProps } from "../../../apps/fieldops/src/mobile-v2-shell";

jest.mock("react-native", () => jest.requireActual("react-native-web"));

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const mockedSpecifiers: string[] = [];

let latestShellQueueCount = -1;
let latestShellOnline: boolean | null = null;
let mockNetworkOnline = true;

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
  mockFieldopsModule("expo-camera", () => ({
    CameraView: () => null,
    useCameraPermissions: () => [{ granted: false }, jest.fn()],
  }));
  mockFieldopsModule("react-native-svg", () => {
    const Shape = () => null;
    return {
      __esModule: true,
      default: Shape,
      Circle: Shape,
      Defs: Shape,
      G: Shape,
      Path: Shape,
      Pattern: Shape,
      Rect: Shape,
      Text: Shape,
    };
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
    randomUUID: () => "00000000-0000-4000-8000-000000009901",
  }));
  mockFieldopsModule("expo-network", () => ({
    getNetworkStateAsync: async () => ({
      isConnected: mockNetworkOnline,
      isInternetReachable: mockNetworkOnline,
    }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  mockFieldopsModule("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
    stopBackgroundLocationTracking: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-shell", () => ({
    ...jest.requireActual("../../../apps/fieldops/src/mobile-v2-shell"),
    ScreenShell: ({ children, queueCount, online }: ScreenShellProps) => {
      latestShellQueueCount = queueCount ?? 0;
      latestShellOnline = online ?? null;
      return <>{children}</>;
    },
  }));
});

afterAll(() => {
  onlineManager.setOnline(true);
  for (const specifier of mockedSpecifiers) {
    jest.dontMock(specifier);
  }
});

beforeEach(() => {
  latestShellQueueCount = -1;
  latestShellOnline = null;
  mockNetworkOnline = true;
  onlineManager.setOnline(true);
});

describe("Residual #1: offline outbox queries use networkMode: 'always'", () => {
  test("queueCountQuery and outboxRowsQuery read and refresh local outbox while offline", async () => {
    const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    mockNetworkOnline = false;
    onlineManager.setOnline(false);

    const rows: MobileV2OutboxEntryView[] = [
      {
        id: "ob-offline-1",
        rpc: "record_stop_parcel_scan_v1",
        status: "queued",
        created_at: "2026-06-01T10:00:00Z",
      },
    ];
    const outbox: MobileV2OutboxDrainBundle = {
      enqueue: jest.fn(async (input) => {
        rows.push({
          id: `ob-offline-${rows.length + 1}`,
          rpc: input.rpc,
          status: "queued",
          created_at: "2026-06-01T10:01:00Z",
        });
      }),
      sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })),
      countPending: jest.fn(async () => rows.length),
      list: jest.fn(async (params) =>
        params?.status?.includes("dead") ? [] : [...rows],
      ),
    };
    const rpc = jest.fn(async () => ({ data: null, error: null }));
    const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2NativeShellProps["supabase"];
    const queryClient = new QueryClient(buildMobileV2QueryClientOptions());
    const localStores = {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: queryClient,
    };

    const view = render(
      <MobileV2NativeShell
        supabase={supabase}
        queryClient={queryClient}
        localStores={localStores}
        outbox={outbox}
        timeZone="Asia/Riyadh"
      />,
    );

    try {
      await waitFor(() => {
        expect(latestShellOnline).toBe(false);
        expect(latestShellQueueCount).toBe(1);
      });

      const countQuery = queryClient.getQueryCache().find({
        queryKey: ["mobile-v2", "native-shell", "outbox-count"],
      });
      const rowsQuery = queryClient.getQueryCache().find({
        queryKey: ["mobile-v2", "native-shell", "outbox-entries"],
        exact: true,
      });
      const deadQuery = queryClient.getQueryCache().find({
        queryKey: ["mobile-v2", "native-shell", "outbox-entries", "dead"],
      });

      expect(countQuery?.options.networkMode).toBe("always");
      expect(rowsQuery?.options.networkMode).toBe("always");
      expect(deadQuery?.options.networkMode).toBe("always");
      expect((rowsQuery?.state.data as ReadonlyArray<unknown> | undefined)?.length).toBe(1);

      // Enqueue a second item while still offline and invalidate — must refresh immediately.
      await act(async () => {
        await outbox.enqueue({ rpc: "record_stop_parcel_scan_v1", args: {} });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-count"] }),
          queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-entries"] }),
        ]);
      });

      await waitFor(() => {
        expect(latestShellQueueCount).toBe(2);
        expect(
          (queryClient.getQueryData(["mobile-v2", "native-shell", "outbox-entries"]) as ReadonlyArray<unknown> | undefined)
            ?.length,
        ).toBe(2);
      });
    } finally {
      view.unmount();
      queryClient.clear();
      onlineManager.setOnline(true);
    }
  });
});

describe("Residual #3: supervisor mount and reload fire zero unauthorized RPCs", () => {
  test("never calls list_lookup_values_v1, resolve_mobile_support_policy_v1, or read_fieldops_inbox_v1 for supervisor across mount and reload", async () => {
    const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");

    let resolveRole!: (value: { data: unknown; error: null }) => void;
    const rpc = jest.fn(async (name: string) => {
      if (name === "auth_get_active_role_v1") {
        return new Promise((resolve) => {
          resolveRole = resolve;
        });
      }
      if (name === "ui_navigation_v1") {
        return {
          data: {
            sections: [
              {
                id: "v2-home",
                label: "Home",
                items: [
                  {
                    id: "mobile-supervisor-today",
                    href: "/mobile/supervisor-today",
                    label: "Approvals",
                    capability: "tasks.read",
                    roles: ["supervisor"],
                    default_home: true,
                  },
                ],
              },
            ],
          },
          error: null,
        };
      }
      if (name === "resolve_fieldops_supervisor_queue_v1") {
        return { data: { supervisor_name: "Supervisor One", queue: [], can_decide: true }, error: null };
      }
      return { data: null, error: null };
    });
    const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2NativeShellProps["supabase"];
    const outbox: MobileV2OutboxDrainBundle = {
      enqueue: jest.fn(async () => undefined),
      sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })),
      countPending: async () => 0,
      list: async () => [],
    };

    const runMountCycle = async () => {
      const queryClient = new QueryClient(buildMobileV2QueryClientOptions());
      const localStores = {
        outboxStore: { clear: jest.fn() },
        cacheStore: { clear: jest.fn() },
        appQueryClient: queryClient,
      };
      const view = render(
        <MobileV2NativeShell
          supabase={supabase}
          queryClient={queryClient}
          localStores={localStores}
          outbox={outbox}
          timeZone="Asia/Riyadh"
        />,
      );
      try {
        await waitFor(() => {
          expect(rpc).toHaveBeenCalledWith("auth_get_active_role_v1", {});
        });
        await act(async () => {
          resolveRole({
            data: { active_role: "supervisor", assigned_roles: ["supervisor"] },
            error: null,
          });
        });
        await waitFor(() => {
          expect(rpc).toHaveBeenCalledWith(
            "resolve_fieldops_supervisor_queue_v1",
            expect.objectContaining({ p_active_role: "supervisor" }),
          );
        });
      } finally {
        view.unmount();
        queryClient.clear();
      }
    };

    // Initial sign-in mount + reload mount
    await runMountCycle();
    await runMountCycle();

    const calledNames = rpc.mock.calls.map(([name]) => name);
    expect(calledNames).not.toContain("list_lookup_values_v1");
    expect(calledNames).not.toContain("resolve_mobile_support_policy_v1");
    expect(calledNames).not.toContain("read_fieldops_inbox_v1");
  });

  test("driver mount fires lookup values, support policy, and inbox after active role settles", async () => {
    const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");

    const rpc = jest.fn(async (name: string) => {
      if (name === "auth_get_active_role_v1") {
        return { data: { active_role: "driver", assigned_roles: ["driver"] }, error: null };
      }
      if (name === "list_lookup_values_v1") {
        return { data: [{ value: "recipient", label: "Recipient" }], error: null };
      }
      if (name === "resolve_mobile_support_policy_v1") {
        return { data: [{ value: { topics: [{ key: "help", label_en: "Help", label_ar: "مساعدة" }] } }], error: null };
      }
      if (name === "read_fieldops_inbox_v1") {
        return { data: { unread_count: 0, items: [] }, error: null };
      }
      return { data: null, error: null };
    });
    const supabase = { rpc, schema: () => ({ rpc }) } as unknown as MobileV2NativeShellProps["supabase"];
    const queryClient = new QueryClient(buildMobileV2QueryClientOptions());
    const localStores = {
      outboxStore: { clear: jest.fn() },
      cacheStore: { clear: jest.fn() },
      appQueryClient: queryClient,
    };
    const outbox: MobileV2OutboxDrainBundle = {
      enqueue: jest.fn(async () => undefined),
      sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })),
      countPending: async () => 0,
      list: async () => [],
    };

    const view = render(
      <MobileV2NativeShell
        supabase={supabase}
        queryClient={queryClient}
        localStores={localStores}
        outbox={outbox}
        timeZone="Asia/Riyadh"
      />,
    );
    try {
      await waitFor(() => {
        const called = rpc.mock.calls.map(([name]) => name);
        expect(called).toContain("list_lookup_values_v1");
        expect(called).toContain("resolve_mobile_support_policy_v1");
        expect(called).toContain("read_fieldops_inbox_v1");
      });
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });
});

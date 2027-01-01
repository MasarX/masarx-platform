/** @jest-environment jsdom */
// #1968: FieldOps Outbox shell header title, localized active/queued +
// online/offline/syncing subtitle with locale digits, manual sync toasts,
// and live-route MobileV2SyncQueueScreen mount without onToggleConnectivity.
import { dirname } from "node:path";
import * as React from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import {
  AR_STRINGS,
  EN_STRINGS,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_NAV_PAYLOAD } from "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
import type { MobileV2LocaleCode } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { parseMobileV2NavigationPayload } from "../../../apps/fieldops/src/mobile-v2-navigation";
import type { MobileV2Connectivity, MobileV2OutboxDisplayEntry } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import type { MobileV2OutboxHandle, MobileV2RpcContext } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2StopDetail, MobileV2StopScreenProps } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import type { MobileV2PodScreenProps } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import type { MobileV2DeliveredReceipt } from "../../../apps/fieldops/src/mobile-v2-delivered-screen";
import type { MobileV2SyncQueueScreenProps } from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";

const rpcModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const NAV_WITH_OUTBOX = parseMobileV2NavigationPayload({
  apps: {
    mobile: {
      sections: [
        ...MOBILE_V2_PREVIEW_NAV_PAYLOAD.apps.mobile.sections,
        {
          id: "v2-outbox-test",
          label: "Outbox",
          items: [
            {
              id: "mobile-outbox",
              label: "Outbox",
              label_ar: "صندوق الصادر",
              href: "/mobile/outbox",
              capability: "tasks.read",
              icon: "sync",
            },
          ],
        },
      ],
    },
  },
});

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly title: string;
  readonly sub?: string;
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly onSyncPress: () => void;
  readonly children?: React.ReactNode;
};
type DrawerProps = { readonly onSelectItem: (item: NavItem) => void };
type AnyElement = React.ReactElement<Record<string, unknown>>;

interface BodyOverrides {
  readonly timeZone?: string | null;
  readonly connectivity?: MobileV2Connectivity;
  readonly outboxEntries?: ReadonlyArray<MobileV2OutboxDisplayEntry>;
  readonly onManualSync?: () => void | Promise<void>;
}

const mockTrees: AnyElement[] = [];
let activeLocale = "en-SA";
let bodyOverrides: BodyOverrides | undefined;
let rpcContextOverride: MobileV2RpcContext | undefined;
let stopDetailOverride: MobileV2StopDetail | undefined;

const FAILED_RETURN_STOP_ID = "44444444-4444-4444-8444-444444444444";

function makeFailedStopDetail(id: string): MobileV2StopDetail {
  return {
    id,
    seq: 1,
    customerInitials: "MX",
    customerName: "MX-TEST-0001",
    trackingCode: "MX-TEST-0001",
    stopType: "delivery",
    hazards: [],
    etaMinutes: 5,
    distanceKm: 1.2,
    window: "10:00",
    addressLines: ["Riyadh"],
    parcels: [{ id: "p-1", code: "PCL-1", status: "pending", state: "failed" }],
    proofChecklist: [],
    timeline: [],
    closeout: {
      state: "failed",
      reason_code: "recipient_unavailable",
      closed_at: "2026-12-28T10:00:00Z",
      allowed_actions: ["mark_return_received"],
    },
  };
}

const mockNative = () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(
    require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }),
    () => jest.requireActual("react"),
  );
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
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
  }));
  jest.doMock(rpcModule, () => {
    const actual = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
    return {
      ...actual,
      MobileV2RpcProvider: (props: Parameters<typeof actual.MobileV2RpcProvider>[0]) =>
        React.createElement(actual.MobileV2RpcProvider, {
          ...props,
          value: rpcContextOverride ?? props.value,
        }),
      useFieldopsNavigationRpc: (options: Parameters<typeof actual.useFieldopsNavigationRpc>[0]) => ({
        ...actual.useFieldopsNavigationRpc(options),
        data: NAV_WITH_OUTBOX,
      }),
      useFieldopsStopDetailRpc: (
        stopId: Parameters<typeof actual.useFieldopsStopDetailRpc>[0],
        fallback: Parameters<typeof actual.useFieldopsStopDetailRpc>[1],
      ) => {
        const result = actual.useFieldopsStopDetailRpc(stopId, fallback);
        if (stopDetailOverride === undefined) return result;
        return {
          ...result,
          data: stopDetailOverride,
          isLoading: false,
          isError: false,
          error: null,
        };
      },
    };
  });
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const {
      MOBILE_V2_DEFAULT_DISPLAY_PREFS: basePrefs,
    } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      const mergedProps = bodyOverrides === undefined ? body.props : { ...(body.props as object), ...bodyOverrides };
      mockTrees.push(renderBody(mergedProps));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const direction = resolveDirectionForLocale(resolveLocaleCode(activeLocale));
        const prefs = { ...basePrefs, locale: activeLocale as MobileV2LocaleCode, direction };
        const value = {
          isHydrated: true,
          themeKey: "hivis" as const,
          theme: MOBILE_V2_THEMES.hivis,
          prefs,
          locale: prefs.locale,
          direction: prefs.direction,
          density: prefs.density,
          setTheme: () => undefined,
          setLocale: () => undefined,
          setDensity: () => undefined,
          reload: async () => undefined,
        };
        return React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CapturePreviewBody, null, children),
        );
      },
    };
  });
});

afterEach(() => {
  cleanup();
  bodyOverrides = undefined;
  rpcContextOverride = undefined;
  stopDetailOverride = undefined;
  activeLocale = "en-SA";
  mockTrees.length = 0;
});

function latestChildren(): AnyElement[] {
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  return React.Children.toArray(tree.props.children as React.ReactNode).filter(
    (child): child is AnyElement => React.isValidElement(child),
  );
}

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const shell = latestChildren().find((child) => child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function latestDrawer(): DrawerProps {
  const { AppDrawer } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const drawer = latestChildren().find((child) => child.type === AppDrawer && "onSelectItem" in child.props);
  if (drawer === undefined) throw new Error("Expected the navigation drawer");
  return drawer.props as unknown as DrawerProps;
}

function findComponentProps<T>(node: React.ReactNode, componentName: string, testID?: string): T | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<Record<string, unknown>>(child)) continue;
    if (typeof child.type === "function" && child.type.name === componentName && (!testID || child.props.testID === testID)) {
      return child.props as unknown as T;
    }
    const match = findComponentProps<T>(child.props.children as React.ReactNode, componentName, testID);
    if (match !== undefined) return match;
  }
  return undefined;
}

function findSyncQueueScreen(node: React.ReactNode): MobileV2SyncQueueScreenProps | undefined {
  return findComponentProps<MobileV2SyncQueueScreenProps>(node, "MobileV2SyncQueueScreen");
}

function findRouteScreen(node: React.ReactNode): { readonly onSelectStop: (id: string) => void } | undefined {
  return findComponentProps<{ readonly onSelectStop: (id: string) => void }>(node, "MobileV2RouteScreen");
}

function findStopScreen(node: React.ReactNode): MobileV2StopScreenProps | undefined {
  return findComponentProps<MobileV2StopScreenProps>(node, "MobileV2StopScreen");
}

function renderOutboxShell(locale: string, overrides?: BodyOverrides): ReturnType<typeof render> {
  activeLocale = locale;
  bodyOverrides = overrides;
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  act(() => {
    latestDrawer().onSelectItem({ id: "mobile-outbox", label: "Outbox" });
  });
  return view;
}

describe("FieldOps V2 Outbox shell header, subtitle, mount and manual sync toasts (#1968)", () => {
  test.each([
    ["en-SA", EN_STRINGS.outbox, "2 to send, online"],
    ["ar-SA", AR_STRINGS.outbox, "تغييران للإرسال، متصل"],
    ["ar-AE", AR_STRINGS.outbox, "تغييران للإرسال، متصل"],
  ] as const)(
    "renders localized Outbox title, active+online subtitle and unwired-toggle-free mount in %s",
    (locale, copy, expectedSub) => {
      const view = renderOutboxShell(locale, {
        timeZone: "Asia/Riyadh",
        connectivity: { online: true, queueCount: 0, syncing: false },
        outboxEntries: [
          { id: "o-1", label: "Row 1", status: "queued", ageMin: 1 },
          { id: "o-2", label: "Row 2", status: "queued", ageMin: 2 },
        ],
      });

      const shell = latestShell();
      expect(shell.title).toBe(copy.title);
      expect(shell.sub).toBe(expectedSub);

      const screenProps = findSyncQueueScreen(shell.children);
      expect(screenProps).toBeDefined();
      expect(screenProps?.onToggleConnectivity).toBeUndefined();
      expect(screenProps?.locale).toBe(locale);
      expect(screenProps?.timeZone).toBe("Asia/Riyadh");
      expect(typeof screenProps?.onFlushNow).toBe("function");
      view.unmount();
    },
  );

  test.each([
    ["en-SA", "To send: 47, offline"],
    ["ar-SA", "للإرسال: ٤٧، غير متصل"],
    ["ar-AE", "للإرسال: 47، غير متصل"],
  ] as const)("renders localized queued+offline subtitle with locale digits in %s", (locale, expectedSub) => {
    const view = renderOutboxShell(locale, {
      connectivity: { online: false, queueCount: 47, syncing: false },
      outboxEntries: [],
    });

    expect(latestShell().sub).toBe(expectedSub);
    view.unmount();
  });

  test.each([
    ["en-SA", EN_STRINGS.outbox],
    ["ar-SA", AR_STRINGS.outbox],
  ] as const)("localizes preview and live manual sync toasts in %s", async (locale, copy) => {
    const previewView = renderOutboxShell(locale, {
      connectivity: { online: true, queueCount: 1, syncing: false },
      outboxEntries: [],
    });
    act(() => latestShell().onSyncPress());
    expect(latestShell().toast).toMatchObject({
      message: copy.manualSyncTriggeredToast,
      kind: "info",
    });
    previewView.unmount();

    let rejectSync: ((reason?: unknown) => void) | undefined;
    const onManualSync = jest.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSync = reject;
        }),
    );
    const liveView = renderOutboxShell(locale, {
      connectivity: { online: true, queueCount: 1, syncing: false },
      outboxEntries: [],
      onManualSync,
    });

    act(() => latestShell().onSyncPress());
    expect(latestShell().toast).toMatchObject({
      message: copy.syncingToast,
      kind: "info",
    });

    await act(async () => {
      rejectSync?.(new Error("network offline"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestShell().toast).toMatchObject({
      message: copy.syncFailedToast,
      kind: "danger",
    });
    liveView.unmount();
  });

  function renderProofShell(result: "deferred" | "offline" | "storage-error") {
    const enqueue = jest.fn(async () => {
      if (result === "storage-error") throw new Error("Storage full");
      return { id: "queued-proof" };
    });
    const supabase = {
      rpc: async (name: string) => ({
        data: name === "resolve_fieldops_pickups_v1"
          ? [{ route_stop_id: FAILED_RETURN_STOP_ID, expected_qty: 1, picked: 1, status: "pending" }]
          : [],
        error: null,
      }),
      schema: () => ({
        rpc: async (name: string) => {
          if (name !== "submit_fieldops_proof_v1") return { data: [], error: null };
          if (result === "offline") throw new TypeError("Failed to fetch");
          return { data: null, status: 429, error: {
            code: "PT429", details: "route_stop_closeout_deferred", message: "Closeout pending",
          } };
        },
      }),
    } as unknown as NonNullable<MobileV2RpcContext["supabase"]>;
    rpcContextOverride = { supabase, activeRole: "driver", outbox: { enqueue } };
    stopDetailOverride = {
      ...makeFailedStopDetail(FAILED_RETURN_STOP_ID),
      closeout: undefined,
      parcels: [{ id: "p-1", code: "PCL-1", status: "scanned" }, { id: "p-2", code: "PCL-2", status: "pending" }],
    };
    renderOutboxShell("ar-SA", { connectivity: { online: result !== "offline", queueCount: 0, syncing: false } });
    return enqueue;
  }

  test.each([
    ["delivered", "deferred"],
    ["partial", "deferred"],
    ["failed", "deferred"],
    ["failed", "offline"],
    ["failed", "storage-error"],
  ] as const)("reports %s proof after %s through the submission callback", async (outcome, result) => {
    const enqueue = renderProofShell(result);
    act(() => latestDrawer().onSelectItem({ id: "mobile-route", label: "Route" }));
    act(() => findRouteScreen(latestShell().children)!.onSelectStop(`stop:${FAILED_RETURN_STOP_ID}`));
    act(() => {
      const stop = findStopScreen(latestShell().children)!;
      if (outcome === "failed") stop.onFail!();
      else stop.onPodSubmit!();
    });
    const pod = findComponentProps<MobileV2PodScreenProps>(latestShell().children, "MobileV2PodScreen")!;
    act(() => {
      if (outcome === "failed") {
        pod.onSubmitFail(pod.policy.failReasons[0]!, {
          note: "No answer", photoCaptured: false, escalateAcknowledged: false, artifactIds: [],
        });
      } else {
        pod.onCommit({
          outcome, methods: ["scan"], scanCodes: outcome === "partial" ? ["PCL-1"] : ["PCL-1", "PCL-2"],
          artifactIds: [], artifacts: [], deliveredBoxIds: [], deliveredBoxNumbers: [],
          otpCode: null, codTenderedAmount: null, handoverMode: "named_recipient", signatureArtifactId: null,
        });
      }
    });
    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledTimes(1);
      if (outcome === "failed") {
        const expected = {
          deferred: { message: AR_STRINGS.delivered.proofPendingSync, kind: "info" },
          offline: { message: AR_STRINGS.pod.savedOnPhone, kind: "warning" },
          "storage-error": { message: AR_STRINGS.pod.proofFailed, kind: "danger" },
        };
        expect(latestShell().toast).toMatchObject(expected[result]);
      } else {
        const view = findComponentProps<{ receipt: MobileV2DeliveredReceipt }>(latestShell().children, "MobileV2DeliveredScreen");
        expect(view?.receipt).toMatchObject({ proofStatus: "deferred", parcelsExpected: outcome === "partial" ? 2 : null });
      }
    });
  });

  test.each(["deferred", "offline"] as const)("pickup proof uses the %s notice", async (result) => {
    const enqueue = renderProofShell(result);
    act(() => latestDrawer().onSelectItem({ id: "mobile-pickup-detail", label: "Pickup" }));
    const pickup = await waitFor(() => {
      const detail = findComponentProps<{ onConfirm: () => void }>(latestShell().children, "MobileV2PickupDetailScreen");
      expect(detail).toBeDefined();
      return detail!;
    });
    act(() => pickup.onConfirm());
    const queue = findComponentProps<{ onPress: () => void }>(latestChildren(), "FxButton", "mobile-action-composer-queue");
    act(() => queue!.onPress());
    await waitFor(() => expect(latestShell().toast).toMatchObject({
      kind: "info",
      message: result === "deferred" ? AR_STRINGS.delivered.proofPendingSync : AR_STRINGS.delivered.waitingToSend,
    }));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["ar-SA", AR_STRINGS],
    ["en-SA", EN_STRINGS],
  ] as const)(
    "queues mark_fieldops_return_received_v1 on retryable network failure and shows waitingToSend alert toast in %s",
    async (locale, strings) => {
      const enqueued: Array<{ rpc: string; args: Record<string, unknown> }> = [];
      const outbox: MobileV2OutboxHandle = {
        enqueue: jest.fn(async (input) => {
          enqueued.push({ rpc: input.rpc, args: input.args });
          return { id: "queued-1" };
        }),
      };
      const supabase = {
        schema: () => ({
          rpc: jest.fn(async (name: string) => {
            if (name === "mark_fieldops_return_received_v1") {
              throw new TypeError("Failed to fetch");
            }
            return { data: [], error: null };
          }),
        }),
      } as unknown as NonNullable<MobileV2RpcContext["supabase"]>;

      activeLocale = locale;
      rpcContextOverride = { supabase, activeRole: "driver", outbox };
      stopDetailOverride = makeFailedStopDetail(FAILED_RETURN_STOP_ID);
      mockTrees.length = 0;

      const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
      const { ToastHost } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
      const view = render(React.createElement(MobileV2PreviewScreen));

      act(() => {
        latestDrawer().onSelectItem({ id: "mobile-route", label: "Route" });
      });
      const routeScreen = findRouteScreen(latestShell().children);
      expect(routeScreen).toBeDefined();
      act(() => {
        routeScreen?.onSelectStop(`stop:${FAILED_RETURN_STOP_ID}`);
      });

      const stopScreen = findStopScreen(latestShell().children);
      expect(stopScreen?.onMarkReturnReceived).toBeDefined();
      act(() => {
        stopScreen?.onMarkReturnReceived?.();
      });

      await waitFor(() => {
        expect(enqueued).toEqual([
          {
            rpc: "mark_fieldops_return_received_v1",
            args: {
              p_stop_id: FAILED_RETURN_STOP_ID,
              p_idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/i),
            },
          },
        ]);
        expect(latestShell().toast).toMatchObject({
          message: strings.delivered.waitingToSend,
          kind: "info",
        });
      });
      expect(latestShell().toast?.message).not.toBe(strings.stop.returnRecordFailed);

      // Verify ToastHost exposes role="alert" (accessibilityRole="alert") for info queued toasts.
      const toastView = render(
        React.createElement(ToastHost, {
          toast: { id: "stop-rto-queued-test", message: strings.delivered.waitingToSend, kind: "info" },
          onDismiss: jest.fn(),
        }),
      );
      const alertNode = toastView.container.querySelector('[accessibilityrole="alert"]');
      expect(alertNode).not.toBeNull();
      expect(alertNode?.textContent).toBe(strings.delivered.waitingToSend);
      toastView.unmount();
      view.unmount();
    },
  );

  test("shows returnRecordFailed danger toast and does not enqueue on non-retryable server refusal", async () => {
    const outbox: MobileV2OutboxHandle = {
      enqueue: jest.fn(async () => ({ id: "unexpected" })),
    };
    const supabase = {
      schema: () => ({
        rpc: jest.fn(async (name: string) => {
          if (name === "mark_fieldops_return_received_v1") {
            return {
              data: null,
              error: { code: "42501", message: "permission denied for function mark_fieldops_return_received_v1" },
            };
          }
          return { data: [], error: null };
        }),
      }),
    } as unknown as NonNullable<MobileV2RpcContext["supabase"]>;

    activeLocale = "ar-SA";
    rpcContextOverride = { supabase, activeRole: "driver", outbox };
    stopDetailOverride = makeFailedStopDetail(FAILED_RETURN_STOP_ID);
    mockTrees.length = 0;

    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));
    act(() => {
      latestDrawer().onSelectItem({ id: "mobile-route", label: "Route" });
    });
    act(() => {
      findRouteScreen(latestShell().children)?.onSelectStop(`stop:${FAILED_RETURN_STOP_ID}`);
    });

    act(() => {
      findStopScreen(latestShell().children)?.onMarkReturnReceived?.();
    });

    await waitFor(() => {
      expect(latestShell().toast).toMatchObject({
        message: AR_STRINGS.stop.returnRecordFailed,
        kind: "danger",
      });
    });
    expect(outbox.enqueue).not.toHaveBeenCalled();
    view.unmount();
  });

  test("updates queued return toast copy after switching locale from en-SA to ar-SA", async () => {
    const outbox: MobileV2OutboxHandle = {
      enqueue: jest.fn(async () => ({ id: "queued-locale-switch" })),
    };
    const supabase = {
      schema: () => ({
        rpc: jest.fn(async (name: string) => {
          if (name === "mark_fieldops_return_received_v1") {
            throw new TypeError("Failed to fetch");
          }
          return { data: [], error: null };
        }),
      }),
    } as unknown as NonNullable<MobileV2RpcContext["supabase"]>;

    activeLocale = "en-SA";
    rpcContextOverride = { supabase, activeRole: "driver", outbox };
    stopDetailOverride = makeFailedStopDetail(FAILED_RETURN_STOP_ID);
    mockTrees.length = 0;

    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const view = render(React.createElement(MobileV2PreviewScreen));
    act(() => {
      latestDrawer().onSelectItem({ id: "mobile-route", label: "Route" });
    });
    act(() => {
      findRouteScreen(latestShell().children)?.onSelectStop(`stop:${FAILED_RETURN_STOP_ID}`);
    });

    activeLocale = "ar-SA";
    view.rerender(React.createElement(MobileV2PreviewScreen));

    act(() => {
      findStopScreen(latestShell().children)?.onMarkReturnReceived?.();
    });

    await waitFor(() => {
      expect(latestShell().toast).toMatchObject({
        message: AR_STRINGS.delivered.waitingToSend,
        kind: "info",
      });
    });
    view.unmount();
  });
});

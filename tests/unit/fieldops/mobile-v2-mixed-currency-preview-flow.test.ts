/** @jest-environment jsdom */
// #1279: end-to-end wired MobileV2PreviewScreen checks for synthetic AED + SAR
// mixed routes across COD Ledger and Cash Drop, plus unrecorded-currency refusal.

import { dirname } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_NAV } from "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
import type {
  MobileV2CashDropLastDrop,
  MobileV2CashDropScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import type { MobileV2CodLedgerScreenProps } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import type {
  MobileV2CashDropEnvelope,
  MobileV2RouteEnvelope,
  MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const rpcModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly tabs: {
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const routeRunId = "11111111-1111-4111-8111-111111111111";
const aedDecisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sarDecisionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const mockTrees: AnyElement[] = [];
let liveState:
  | {
      readonly context: MobileV2RpcContext;
      readonly route: MobileV2RouteEnvelope;
      cashDrop: MobileV2CashDropEnvelope;
      readonly refetchCashDrop: jest.Mock;
      readonly refetchRoute: jest.Mock;
      readonly refetchEor: jest.Mock;
    }
  | undefined;

afterEach(() => {
  liveState = undefined;
  mockTrees.length = 0;
});

const mockNative = () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  jest.doMock(
    require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }),
    () => jest.requireActual("react"),
  );
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // Hoisted dependencies use the module-name mock above.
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
      useMobileV2Rpc: () => liveState?.context ?? actual.useMobileV2Rpc(),
      useFieldopsNavigationRpc: (options: Parameters<typeof actual.useFieldopsNavigationRpc>[0]) => ({
        ...actual.useFieldopsNavigationRpc(options),
        data: MOBILE_V2_PREVIEW_NAV,
      }),
      useFieldopsRouteRpc: (options: Parameters<typeof actual.useFieldopsRouteRpc>[0]) => ({
        ...actual.useFieldopsRouteRpc(options),
        data: liveState?.route,
        refetch: liveState?.refetchRoute ?? (async () => ({ data: liveState?.route })),
      }),
      useFieldopsCashDropRpc: (options: Parameters<typeof actual.useFieldopsCashDropRpc>[0]) => ({
        ...actual.useFieldopsCashDropRpc(options),
        data: liveState?.cashDrop,
        refetch: liveState?.refetchCashDrop ?? (async () => ({ data: liveState?.cashDrop })),
      }),
      useFieldopsEorRpc: (options: Parameters<typeof actual.useFieldopsEorRpc>[0]) => ({
        ...actual.useFieldopsEorRpc(options),
        refetch: liveState?.refetchEor ?? (async () => ({ data: undefined })),
      }),
      useFieldopsSignCashDropMutation: () => {
        const { useMutation } = require("@tanstack/react-query") as typeof import("@tanstack/react-query");
        return useMutation({
          mutationFn: (input: Parameters<typeof actual.signFieldopsCashDrop>[1]) =>
            actual.signFieldopsCashDrop(liveState?.context ?? { supabase: null, activeRole: "driver" }, input),
        });
      },
    };
  });
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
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
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      mockTrees.push(renderBody(body.props));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) =>
        React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CapturePreviewBody, null, children),
        ),
    };
  });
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
  if (shell === undefined) throw new Error("Expected ScreenShell");
  return shell.props as unknown as ShellProps;
}

function findElementByName<TProps>(node: React.ReactNode, name: string): TProps | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<Record<string, unknown>>(child)) continue;
    if (typeof child.type === "function" && child.type.name === name) {
      return child.props as unknown as TProps;
    }
    const nested = findElementByName<TProps>(child.props.children as React.ReactNode, name);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function openTab(tabId: string): void {
  const { tabs } = latestShell();
  const item = tabs.visibleSections.flatMap((s) => s.items).find((entry) => entry.id === tabId);
  if (item === undefined) throw new Error(`Missing tab ${tabId}`);
  act(() => tabs.onPressTab(item));
}

describe("MobileV2PreviewScreen wired mixed-currency handover flow (#1279)", () => {
  test("submits AED and SAR handovers independently from COD Ledger and Cash Drop with independent readbacks", async () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    const rows = [
      { id: "stop:1", seq: 1, customer: "Customer AED 1", address: "Addr 1", sla: "10:00", status: "done" as const, cod: 100, codCurrency: "AED", fragile: false, attempts: 1 },
      { id: "stop:2", seq: 2, customer: "Customer AED 2", address: "Addr 2", sla: "10:30", status: "pending" as const, cod: 40, codCurrency: "AED", fragile: false, attempts: 0 },
      { id: "stop:3", seq: 3, customer: "Customer SAR 1", address: "Addr 3", sla: "11:00", status: "done" as const, cod: 50, codCurrency: "SAR", fragile: false, attempts: 1 },
      { id: "stop:4", seq: 4, customer: "Customer SAR 2", address: "Addr 4", sla: "11:30", status: "pending" as const, cod: 70, codCurrency: "SAR", fragile: false, attempts: 0 },
    ];
    let latestServerDrop: MobileV2CashDropLastDrop | null = null;
    const signCalls: Array<Record<string, unknown>> = [];
    const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "sign_fieldops_cash_drop_v2") {
        signCalls.push(args);
        const currency = String(args.p_currency);
        const decisionLogId = currency === "AED" ? aedDecisionId : sarDecisionId;
        const expected = Number(args.p_expected_amount);
        const actual = Number(args.p_actual_amount);
        latestServerDrop = {
          decisionLogId,
          state: actual === expected ? "balanced" : "variance",
          expectedSar: expected,
          actualSar: actual,
          varianceSar: actual - expected,
          currency,
          submittedAt: "2026-12-28T10:10:00Z",
        };
        return {
          data: {
            ok: true,
            decision_log_id: decisionLogId,
            state: latestServerDrop.state,
            currency,
            variance_amount: latestServerDrop.varianceSar,
          },
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const baseCashDrop = mapFieldopsCashDropEnvelope({
      expected_sar: 0,
      expected_currency: null,
      route_cash_totals: [
        { currency: "AED", collected_amount: 100 },
        { currency: "SAR", collected_amount: 50 },
      ],
      safe_location: "Test safe",
      latest_drop: null,
    });

    const refetchCashDrop = jest.fn(async () => {
      if (liveState !== undefined) {
        liveState.cashDrop = { ...baseCashDrop, lastDrop: latestServerDrop };
      }
      return { data: liveState?.cashDrop };
    });

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: { organization_id: "30000000-0000-4000-8000-000000000001" },
        supabase: { schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows,
        totalStops: rows.length,
        routeId: "TEST-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary(rows),
      },
      cashDrop: baseCashDrop,
      refetchCashDrop,
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    // 1) COD Ledger: submit AED (100) then SAR (50) using matching server totals
    openTab("mobile-cod-ledger");
    const initialLedger = findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen");
    expect(initialLedger?.handoverOptions).toEqual([
      { currency: "AED", amount: 100 },
      { currency: "SAR", amount: 50 },
    ]);

    act(() => initialLedger?.onHandOver?.("AED"));
    await waitFor(() => expect(signCalls).toHaveLength(1));
    expect(signCalls[0]).toMatchObject({
      p_currency: "AED",
      p_expected_amount: 100,
      p_actual_amount: 100,
      p_route_run_id: routeRunId,
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.lastHandoffs).toEqual([
        expect.objectContaining({ decisionLogId: aedDecisionId, currency: "AED", actualSar: 100 }),
      ]),
    );

    act(() => findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.onHandOver?.("SAR"));
    await waitFor(() => expect(signCalls).toHaveLength(2));
    expect(signCalls[1]).toMatchObject({
      p_currency: "SAR",
      p_expected_amount: 50,
      p_actual_amount: 50,
      p_route_run_id: routeRunId,
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.lastHandoffs).toEqual([
        expect.objectContaining({ decisionLogId: aedDecisionId, currency: "AED", actualSar: 100 }),
        expect.objectContaining({ decisionLogId: sarDecisionId, currency: "SAR", actualSar: 50 }),
      ]),
    );

    // 2) Cash Drop: independent selection, count state, submission, and readback per currency
    openTab("mobile-cash-drop");
    const aedCashDrop = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    expect(aedCashDrop).toMatchObject({
      currency: "AED",
      expectedSar: 100,
      countedSar: null,
      currencyOptions: [
        { currency: "AED", amount: 100 },
        { currency: "SAR", amount: 50 },
      ],
      lastDrop: expect.objectContaining({ decisionLogId: aedDecisionId, currency: "AED" }),
    });

    act(() => aedCashDrop?.onCountedChange(100));
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSelectCurrency?.("SAR"));

    const sarCashDrop = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    expect(sarCashDrop).toMatchObject({
      currency: "SAR",
      expectedSar: 50,
      countedSar: null,
      lastDrop: expect.objectContaining({ decisionLogId: sarDecisionId, currency: "SAR" }),
    });

    act(() => sarCashDrop?.onCountedChange(50));
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    await waitFor(() => expect(signCalls).toHaveLength(3));
    expect(signCalls[2]).toMatchObject({
      p_currency: "SAR",
      p_expected_amount: 50,
      p_actual_amount: 50,
      p_route_run_id: routeRunId,
    });

    // Switching back to AED keeps AED's independent counted value and AED's independent readback.
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSelectCurrency?.("AED"));
    expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")).toMatchObject({
      currency: "AED",
      expectedSar: 100,
      countedSar: 100,
      lastDrop: expect.objectContaining({ decisionLogId: aedDecisionId, currency: "AED" }),
    });

    view.unmount();
  });

  test("preserves unrecorded/null currency refusal across COD Ledger and Cash Drop on mixed routes", () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    const rows = [
      { id: "stop:1", seq: 1, customer: "Customer AED", address: "Addr 1", sla: "10:00", status: "done" as const, cod: 100, codCurrency: "AED", fragile: false, attempts: 1 },
      { id: "stop:2", seq: 2, customer: "Customer SAR", address: "Addr 2", sla: "11:00", status: "done" as const, cod: 50, codCurrency: "SAR", fragile: false, attempts: 1 },
      { id: "stop:3", seq: 3, customer: "Customer Null", address: "Addr 3", sla: "12:00", status: "done" as const, cod: 17.375, codCurrency: null, fragile: false, attempts: 1 },
    ];
    const rpc = jest.fn(async () => ({ data: [], error: null }));

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: { organization_id: "30000000-0000-4000-8000-000000000001" },
        supabase: { schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows,
        totalStops: rows.length,
        routeId: "TEST-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary(rows),
      },
      cashDrop: mapFieldopsCashDropEnvelope({
        expected_sar: 0,
        expected_currency: null,
        route_cash_totals: [
          { currency: "AED", collected_amount: 100 },
          { currency: "SAR", collected_amount: 50 },
          { currency: null, collected_amount: 17.375 },
        ],
        safe_location: "Test safe",
        latest_drop: null,
      }),
      refetchCashDrop: jest.fn(async () => ({ data: liveState?.cashDrop })),
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    openTab("mobile-cod-ledger");
    const ledger = findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen");
    expect(ledger?.hasUnrecordedCash).toBe(true);
    expect(ledger?.handoverOptions).toEqual([]);
    act(() => ledger?.onHandOver?.("AED"));

    openTab("mobile-cash-drop");
    const cashDrop = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    expect(cashDrop).toMatchObject({
      currency: null,
      currencyOptions: undefined,
      hasUnrecordedCash: true,
      unrecordedAmount: 17.375,
    });
    act(() => cashDrop?.onSubmit?.());

    const signCalls = rpc.mock.calls.filter(([name]) => name === "sign_fieldops_cash_drop_v2");
    expect(signCalls).toHaveLength(0);
    view.unmount();
  });

  test("blocks double taps and second-currency submissions across COD Ledger and Cash Drop until readback settles, then releases on settlement and error", async () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    const rows = [
      { id: "stop:1", seq: 1, customer: "Customer AED", address: "Addr 1", sla: "10:00", status: "done" as const, cod: 100, codCurrency: "AED", fragile: false, attempts: 1 },
      { id: "stop:2", seq: 2, customer: "Customer SAR", address: "Addr 2", sla: "11:00", status: "done" as const, cod: 50, codCurrency: "SAR", fragile: false, attempts: 1 },
    ];
    let latestServerDrop: MobileV2CashDropLastDrop | null = null;
    let failNextSign = false;
    const signCalls: Array<Record<string, unknown>> = [];
    const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "sign_fieldops_cash_drop_v2") {
        signCalls.push(args);
        if (failNextSign) {
          failNextSign = false;
          return { data: null, error: { message: "simulated sign failure" } };
        }
        const currency = String(args.p_currency);
        const decisionLogId = currency === "AED" ? aedDecisionId : sarDecisionId;
        const expected = Number(args.p_expected_amount);
        const actual = Number(args.p_actual_amount);
        latestServerDrop = {
          decisionLogId,
          state: "balanced",
          expectedSar: expected,
          actualSar: actual,
          varianceSar: 0,
          currency,
          submittedAt: "2026-12-28T10:15:00Z",
        };
        return {
          data: {
            ok: true,
            decision_log_id: decisionLogId,
            state: "balanced",
            currency,
            variance_amount: 0,
          },
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const baseCashDrop = mapFieldopsCashDropEnvelope({
      expected_sar: 0,
      expected_currency: null,
      route_cash_totals: [
        { currency: "AED", collected_amount: 100 },
        { currency: "SAR", collected_amount: 50 },
      ],
      safe_location: "Test safe",
      latest_drop: null,
    });

    let resolveReadback: (() => void) | null = null;
    let rejectNextReadback = false;
    const refetchCashDrop = jest.fn(async () => {
      if (rejectNextReadback) {
        rejectNextReadback = false;
        throw new Error("readback network failure");
      }
      await new Promise<void>((resolve) => {
        resolveReadback = resolve;
      });
      if (liveState !== undefined) {
        liveState.cashDrop = { ...baseCashDrop, lastDrop: latestServerDrop };
      }
      return { data: liveState?.cashDrop };
    });

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: { organization_id: "30000000-0000-4000-8000-000000000001" },
        supabase: { schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows,
        totalStops: rows.length,
        routeId: "TEST-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary(rows),
      },
      cashDrop: baseCashDrop,
      refetchCashDrop,
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    // 1) COD Ledger: synchronous double tap and second currency tap are blocked before and during readback
    openTab("mobile-cod-ledger");
    const ledger = findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen");
    act(() => {
      ledger?.onHandOver?.("AED");
      ledger?.onHandOver?.("AED");
      ledger?.onHandOver?.("SAR");
    });

    await waitFor(() => expect(refetchCashDrop).toHaveBeenCalledTimes(1));
    expect(signCalls).toHaveLength(1);
    expect(signCalls[0]).toMatchObject({ p_currency: "AED", p_expected_amount: 100, p_actual_amount: 100 });
    // Even after the mutation itself resolved, submitting stays true until refetch readback settles.
    expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.submitting).toBe(true);

    // Tapping SAR while AED readback is still pending must be blocked.
    act(() => {
      findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.onHandOver?.("SAR");
    });
    expect(signCalls).toHaveLength(1);

    // Once AED readback settles, submitting clears and SAR handover is permitted.
    act(() => {
      resolveReadback?.();
      resolveReadback = null;
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.submitting).toBe(false),
    );
    expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.lastHandoffs).toEqual([
      expect.objectContaining({ decisionLogId: aedDecisionId, currency: "AED" }),
    ]);

    act(() => {
      findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.onHandOver?.("SAR");
    });
    await waitFor(() => expect(refetchCashDrop).toHaveBeenCalledTimes(2));
    expect(signCalls).toHaveLength(2);
    expect(signCalls[1]).toMatchObject({ p_currency: "SAR", p_expected_amount: 50, p_actual_amount: 50 });
    act(() => {
      resolveReadback?.();
      resolveReadback = null;
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen")?.submitting).toBe(false),
    );

    // 2) Cash Drop: synchronous double tap and cross-currency submit blocked while readback is pending
    openTab("mobile-cash-drop");
    const cashDropAed = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    act(() => cashDropAed?.onCountedChange(100));
    act(() => {
      const current = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
      current?.onSubmit?.();
      current?.onSubmit?.();
    });
    await waitFor(() => expect(refetchCashDrop).toHaveBeenCalledTimes(3));
    expect(signCalls).toHaveLength(3);
    expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(true);

    // Switching to SAR and attempting submit before AED readback settles stays blocked.
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSelectCurrency?.("SAR"));
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onCountedChange(50));
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    expect(signCalls).toHaveLength(3);

    // Settle AED readback, then verify lock also releases on readback rejection and on mutation error.
    act(() => {
      resolveReadback?.();
      resolveReadback = null;
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(false),
    );

    rejectNextReadback = true;
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    await waitFor(() => expect(signCalls).toHaveLength(4));
    await waitFor(() =>
      expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(false),
    );

    failNextSign = true;
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    await waitFor(() => expect(signCalls).toHaveLength(5));
    await waitFor(() =>
      expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(false),
    );

    // After error release, a fresh SAR submit succeeds cleanly.
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    await waitFor(() => expect(refetchCashDrop).toHaveBeenCalledTimes(5));
    expect(signCalls).toHaveLength(6);
    act(() => {
      resolveReadback?.();
      resolveReadback = null;
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(false),
    );

    view.unmount();
  });

  test("fails closed on non-mixed routes when server explicitly sends expected_currency null with empty route_cash_totals", () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    const rows = [
      { id: "stop:1", seq: 1, customer: "Customer SAR", address: "Addr 1", sla: "10:00", status: "pending" as const, cod: 150, codCurrency: "SAR", fragile: false, attempts: 0 },
    ];
    const rpc = jest.fn(async () => ({ data: [], error: null }));

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: { organization_id: "30000000-0000-4000-8000-000000000001" },
        supabase: { schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows,
        totalStops: rows.length,
        routeId: "TEST-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary(rows),
      },
      cashDrop: mapFieldopsCashDropEnvelope({
        expected_sar: 0,
        expected_currency: null,
        route_cash_totals: [],
        safe_location: "Test safe",
        latest_drop: null,
      }),
      refetchCashDrop: jest.fn(async () => ({ data: liveState?.cashDrop })),
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    openTab("mobile-cod-ledger");
    const ledger = findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen");
    expect(ledger?.handoverOptions).toEqual([]);
    act(() => ledger?.onHandOver?.());
    act(() => ledger?.onHandOver?.("SAR"));

    openTab("mobile-cash-drop");
    const cashDrop = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    expect(cashDrop).toMatchObject({
      currency: null,
      currencyOptions: undefined,
      hasUnrecordedCash: false,
    });
    act(() => cashDrop?.onSubmit?.());

    const signCalls = rpc.mock.calls.filter(([name]) => name === "sign_fieldops_cash_drop_v2");
    expect(signCalls).toHaveLength(0);
    view.unmount();
  });

  test("preserves explicit server expected_currency and expected_sar on non-mixed routes when route_cash_totals is empty", async () => {
    const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    // Non-mixed route whose pending stop carries a different currency (AED) than
    // the server's explicit expected_currency ("SAR") and expected_sar (250).
    const rows = [
      { id: "stop:1", seq: 1, customer: "Customer AED Pending", address: "Addr 1", sla: "10:00", status: "pending" as const, cod: 100, codCurrency: "AED", fragile: false, attempts: 0 },
    ];
    let latestServerDrop: MobileV2CashDropLastDrop | null = null;
    const signCalls: Array<Record<string, unknown>> = [];
    const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "sign_fieldops_cash_drop_v2") {
        signCalls.push(args);
        latestServerDrop = {
          decisionLogId: sarDecisionId,
          state: "balanced",
          expectedSar: Number(args.p_expected_amount),
          actualSar: Number(args.p_actual_amount),
          varianceSar: 0,
          currency: String(args.p_currency),
          submittedAt: "2026-12-28T10:20:00Z",
        };
        return {
          data: {
            ok: true,
            decision_log_id: sarDecisionId,
            state: "balanced",
            currency: String(args.p_currency),
            variance_amount: 0,
          },
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const baseCashDrop = mapFieldopsCashDropEnvelope({
      expected_sar: 250,
      expected_currency: "SAR",
      route_cash_totals: [],
      safe_location: "Test safe",
      latest_drop: null,
    });

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: { organization_id: "30000000-0000-4000-8000-000000000001" },
        supabase: { schema: () => ({ rpc }) } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows,
        totalStops: rows.length,
        routeId: "TEST-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary(rows),
      },
      cashDrop: baseCashDrop,
      refetchCashDrop: jest.fn(async () => {
        if (liveState !== undefined) {
          liveState.cashDrop = { ...baseCashDrop, lastDrop: latestServerDrop };
        }
        return { data: liveState?.cashDrop };
      }),
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    openTab("mobile-cod-ledger");
    const ledger = findElementByName<MobileV2CodLedgerScreenProps>(latestChildren(), "MobileV2CodLedgerScreen");
    expect(ledger?.handoverOptions).toEqual([{ currency: "SAR", amount: 250 }]);

    openTab("mobile-cash-drop");
    const cashDrop = findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen");
    expect(cashDrop).toMatchObject({
      currency: "SAR",
      expectedSar: 250,
      currencyOptions: undefined,
    });

    act(() => cashDrop?.onCountedChange(250));
    act(() => findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.onSubmit?.());
    await waitFor(() => expect(signCalls).toHaveLength(1));
    expect(signCalls[0]).toMatchObject({
      p_currency: "SAR",
      p_expected_amount: 250,
      p_actual_amount: 250,
      p_route_run_id: routeRunId,
    });
    await waitFor(() =>
      expect(findElementByName<MobileV2CashDropScreenProps>(latestChildren(), "MobileV2CashDropScreen")?.submitting).toBe(false),
    );

    view.unmount();
  });

  test("uses the server tenant currency for an empty route in both handover flows", async () => {
    const { MobileV2PreviewScreen } = require(
      previewModule,
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    const { mapFieldopsCashDropEnvelope, projectMobileV2TodaySummary } =
      jest.requireActual(
        rpcModule,
      ) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");

    let latestServerDrop: MobileV2CashDropLastDrop | null = null;
    const signCalls: Array<Record<string, unknown>> = [];
    const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "sign_fieldops_cash_drop_v2") {
        signCalls.push(args);
        latestServerDrop = {
          decisionLogId: aedDecisionId,
          state: "balanced",
          expectedSar: Number(args.p_expected_amount),
          actualSar: Number(args.p_actual_amount),
          varianceSar: 0,
          currency: String(args.p_currency),
          submittedAt: "2026-12-28T10:30:00Z",
        };
        return {
          data: {
            ok: true,
            decision_log_id: aedDecisionId,
            state: "balanced",
            currency: String(args.p_currency),
            variance_amount: 0,
          },
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const baseCashDrop = mapFieldopsCashDropEnvelope({
      expected_sar: 0,
      expected_currency: "AED",
      route_cash_totals: [],
      safe_location: "Test safe",
      latest_drop: null,
    });

    liveState = {
      context: {
        activeRole: "driver",
        policyContext: {
          organization_id: "30000000-0000-4000-8000-000000000001",
        },
        supabase: {
          schema: () => ({ rpc }),
        } as unknown as MobileV2RpcContext["supabase"],
      },
      route: {
        rows: [],
        totalStops: 0,
        routeId: "EMPTY-ROUTE",
        routeRunId,
        manifestSummary: null,
        today: projectMobileV2TodaySummary([]),
      },
      cashDrop: baseCashDrop,
      refetchCashDrop: jest.fn(async () => {
        if (liveState !== undefined) {
          liveState.cashDrop = { ...baseCashDrop, lastDrop: latestServerDrop };
        }
        return { data: liveState?.cashDrop };
      }),
      refetchRoute: jest.fn(async () => ({ data: liveState?.route })),
      refetchEor: jest.fn(async () => ({ data: undefined })),
    };

    const view = render(React.createElement(MobileV2PreviewScreen));

    openTab("mobile-cod-ledger");
    const ledger = findElementByName<MobileV2CodLedgerScreenProps>(
      latestChildren(),
      "MobileV2CodLedgerScreen",
    );
    expect(ledger?.handoverOptions).toEqual([{ currency: "AED", amount: 0 }]);
    expect(ledger?.currency).toBe("AED");
    act(() => ledger?.onHandOver?.("AED"));
    await waitFor(() => expect(signCalls).toHaveLength(1));
    expect(signCalls[0]).toMatchObject({
      p_currency: "AED",
      p_expected_amount: 0,
      p_actual_amount: 0,
      p_route_run_id: routeRunId,
    });

    openTab("mobile-cash-drop");
    const cashDrop = findElementByName<MobileV2CashDropScreenProps>(
      latestChildren(),
      "MobileV2CashDropScreen",
    );
    expect(cashDrop).toMatchObject({
      currency: "AED",
      expectedSar: 0,
      countedSar: null,
      currencyOptions: undefined,
    });
    act(() => cashDrop?.onCountedChange(0));
    act(() =>
      findElementByName<MobileV2CashDropScreenProps>(
        latestChildren(),
        "MobileV2CashDropScreen",
      )?.onSubmit?.(),
    );
    await waitFor(() => expect(signCalls).toHaveLength(2));
    expect(signCalls[1]).toMatchObject({
      p_currency: "AED",
      p_expected_amount: 0,
      p_actual_amount: 0,
      p_route_run_id: routeRunId,
    });

    view.unmount();
  });
});

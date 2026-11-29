// #600 slice 6: Today never adds COD in different currencies together,
// and a failed stop refresh (for example after a proof-of-delivery save)
// keeps the loaded stop with the error and a retry. The showcase (no
// Supabase client) still renders the fixtures.

import * as React from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  fieldopsRouteQuery,
  projectMobileV2TodaySummary,
  type MobileV2RouteEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { MobileV2RouteStop } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { formatMobileV2CurrencyCompact } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import {
  MOBILE_V2_PREVIEW_ROUTE,
  MOBILE_V2_PREVIEW_STOP,
  MOBILE_V2_PREVIEW_TODAY,
} from "../../../apps/fieldops/src/fixtures";

const THEME = MOBILE_V2_THEMES.hivis;
const LIVE = EN_STRINGS.liveReads;
const ROUTE_RUN_ID = "00000000-0000-4000-8000-000000000600";

function createReactNativeMock() {
  const ReactRuntime = require("react") as typeof React;
  const native = (name: string) =>
    function MockNativeComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    ActivityIndicator: native("ActivityIndicator"),
    Animated: { View: native("AnimatedView"), Value: class {}, timing: () => ({ start: () => undefined }) },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Easing: { out: () => 0, cubic: 0 },
    Platform: { OS: "ios", select: (options: { readonly ios?: unknown; readonly default?: unknown }) => options.ios ?? options.default },
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: {
      create: <T>(styles: T): T => styles,
      hairlineWidth: 1,
    },
    Text: native("Text"),
    TextInput: native("TextInput"),
    View: native("View"),
  };
}

function createReactNativeSvgMock() {
  const ReactRuntime = require("react") as typeof React;
  const svg = (name: string) =>
    function MockSvgComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    __esModule: true,
    default: svg("Svg"),
    Circle: svg("Circle"),
    Defs: svg("Defs"),
    G: svg("G"),
    Path: svg("Path"),
    Pattern: svg("Pattern"),
    Rect: svg("Rect"),
    Text: svg("SvgText"),
  };
}

function mockNativeModules(): void {
  jest.doMock("react-native", createReactNativeMock);
  jest.doMock("../../../apps/fieldops/node_modules/react-native", createReactNativeMock, { virtual: true });
  jest.doMock("react-native-svg", createReactNativeSvgMock);
  try {
    jest.doMock(
      require.resolve("../../../apps/fieldops/node_modules/react-native"),
      createReactNativeMock,
    );
  } catch {
    // Clean installs may not have an app-local package; the module-name mock covers that path.
  }
}

interface ShallowElement {
  readonly type: unknown;
  readonly props: { readonly children?: React.ReactNode } & Record<string, unknown>;
}

function isElement(node: unknown): node is ShallowElement {
  return node !== null && typeof node === "object" && "props" in node && "type" in node;
}

// Shallow walk: function components are not rendered, only their props and children.
function collectElements(node: React.ReactNode): ShallowElement[] {
  if (Array.isArray(node)) return node.flatMap(collectElements);
  if (!isElement(node)) return [];
  return [node, ...collectElements(node.props.children)];
}

function collectText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isElement(node)) return `${collectText(node.props.children)}|`;
  return "";
}

function elementsNamed(tree: React.ReactNode, name: string): ShallowElement[] {
  return collectElements(tree).filter((el) => typeof el.type === "function" && el.type.name === name);
}

function routeStop(overrides: Partial<MobileV2RouteStop> & Pick<MobileV2RouteStop, "id" | "seq" | "status">): MobileV2RouteStop {
  return {
    customer: `Test Recipient ${overrides.seq}`,
    address: `Test Address ${overrides.seq}`,
    sla: "—",
    cod: 0,
    fragile: false,
    attempts: 0,
    ...overrides,
  };
}

// Open stops in two currencies, plus a done stop that must not count.
const MIXED_ROWS: ReadonlyArray<MobileV2RouteStop> = [
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000061", seq: 1, status: "done", cod: 999, codCurrency: "AED" }),
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000062", seq: 2, status: "current", cod: 100, codCurrency: "AED" }),
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000063", seq: 3, status: "pending", cod: 70, codCurrency: "SAR" }),
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000064", seq: 4, status: "pending", cod: 50, codCurrency: "SAR" }),
];

function liveTask(n: number, codAmount: number, codCurrency: string) {
  return {
    task_id: `stop:00000000-0000-4000-8000-00000000007${n}`,
    type: "delivery",
    title: `TEST-007${n}`,
    sub: null,
    urgency: n === 1 ? "now" : "today",
    cta: "Start",
    route: `/mobile/stop/00000000-0000-4000-8000-00000000007${n}`,
    eta_iso: null,
    priority: 50,
    area: null,
    code: `TEST-007${n}`,
    action: "delivery",
    tone: "neutral",
    meta: { route_run_id: ROUTE_RUN_ID, sequence_order: n, cod_amount: codAmount, cod_currency: codCurrency },
  };
}

function liveRouteClient(tasks: unknown) {
  // The manifest resolver is reported missing, which the route read treats as "no manifest".
  const missing = { data: null, error: { message: "PGRST202: Could not find the function" } };
  const calls: string[] = [];
  const rpc = async (name: string) => {
    calls.push(name);
    return { data: tasks, error: null };
  };
  const client = { rpc, schema: () => ({ rpc: async () => missing }) };
  return { client: client as unknown as SupabaseClient, calls };
}

function routeFixture(): MobileV2RouteEnvelope {
  return {
    rows: MOBILE_V2_PREVIEW_ROUTE.rows,
    totalStops: MOBILE_V2_PREVIEW_ROUTE.totalStops,
    routeId: null,
    routeRunId: null,
    manifestSummary: null,
    currency: MOBILE_V2_PREVIEW_ROUTE.currency,
    today: MOBILE_V2_PREVIEW_TODAY,
  };
}

function routeCtx(supabase: SupabaseClient | null) {
  return { supabase, activeRole: "driver" as const, policyContext: {} };
}

describe("FieldOps COD per currency on Today (#600 slice 6)", () => {
  test("two currencies give two totals, never one sum", () => {
    const today = projectMobileV2TodaySummary(MIXED_ROWS, "SAR");
    expect(today.codExpected).toBeNull();
    expect(today.codTotals).toEqual([
      { currency: "AED", amount: 100 },
      { currency: "SAR", amount: 120 },
    ]);
    expect(today.codTotals?.some((t) => t.amount === 220)).toBe(false);
  });

  test("one currency keeps a single total in that currency", () => {
    const today = projectMobileV2TodaySummary(MIXED_ROWS.filter((r) => r.codCurrency === "SAR"), "AED");
    expect(today.codExpected).toBe(120);
    expect(today.codCurrency).toBe("SAR");
    expect(today.codTotals).toBeUndefined();
  });

  test("the live route read keeps each stop's currency and totals per currency", async () => {
    const { client, calls } = liveRouteClient([liveTask(1, 100, "AED"), liveTask(2, 70, "SAR"), liveTask(3, 50, "SAR")]);
    const query = fieldopsRouteQuery(routeCtx(client), { fallback: routeFixture() });
    const envelope = await query.queryFn();
    expect(calls).toEqual(["resolve_fieldops_tasks_v1"]);
    expect(envelope.rows.map((r) => r.codCurrency)).toEqual(["AED", "SAR", "SAR"]);
    expect(envelope.today.codExpected).toBeNull();
    expect(envelope.today.codTotals).toEqual([
      { currency: "AED", amount: 100 },
      { currency: "SAR", amount: 120 },
    ]);
    expect(envelope.today.activeStop?.codCurrency).toBe("AED");
  });
});

describe("FieldOps slice 6 renders (#600)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockNativeModules();
  });

  test("Today shows one COD total per currency and never their sum", () => {
    const { MobileV2TodayScreen } =
      require("../../../apps/fieldops/src/mobile-v2-today-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-today-screen");
    const text = collectText(MobileV2TodayScreen({ theme: THEME, blockers: [], ...projectMobileV2TodaySummary(MIXED_ROWS, "SAR") }));
    expect(text).toContain(formatMobileV2CurrencyCompact(100, "AED"));
    expect(text).toContain(formatMobileV2CurrencyCompact(120, "SAR"));
    expect(text).not.toContain(formatMobileV2CurrencyCompact(220, "SAR"));
    expect(text).not.toContain(formatMobileV2CurrencyCompact(220, "AED"));
    // The active stop (AED) shows its COD in its own currency, not the route's.
    expect(text).toContain("Test Recipient 2");
    expect(text).not.toContain(formatMobileV2CurrencyCompact(100, "SAR"));
  });

  function renderStopState(rpc: { isLoading: boolean; isError: boolean; data: unknown }) {
    const { MobileV2StopDetailStateView } =
      require("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view");
    const refetch = jest.fn(async () => undefined);
    const wrapper = MobileV2StopDetailStateView({
      theme: THEME,
      locale: "en",
      rpc: { ...rpc, refetch },
      strings: LIVE,
      errorMessage: LIVE.stopLoadFailed,
      onOpenRoute: jest.fn(),
      children: "proof-wizard",
    });
    // Render the inner list state view one level down.
    const inner = wrapper.type as (props: unknown) => React.ReactNode;
    const tree = inner(wrapper.props);
    return { wrapper, tree, text: collectText(tree), refetch };
  }

  test("a failed refresh after a POD save keeps the stop and shows the error with a retry", () => {
    const { wrapper, tree, text, refetch } = renderStopState({ isLoading: false, isError: true, data: MOBILE_V2_PREVIEW_STOP });
    expect(wrapper.props.isError).toBe(false);
    expect(text).toContain("proof-wizard");
    expect(text).toContain(LIVE.stopRefreshFailed);
    expect(text).toContain(LIVE.stopLoadFailed);
    expect(collectElements(tree).some((el) => el.props.accessibilityRole === "alert")).toBe(true);
    const retry = elementsNamed(tree, "FxButton");
    expect(retry).toHaveLength(1);
    expect(retry[0].props.accessibilityLabel).toBe(LIVE.retry);
    (retry[0].props.onPress as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  test("the stop keeps the same place when the refresh fails, so the wizard keeps its state", () => {
    const ok = renderStopState({ isLoading: false, isError: false, data: MOBILE_V2_PREVIEW_STOP });
    const failed = renderStopState({ isLoading: false, isError: true, data: MOBILE_V2_PREVIEW_STOP });
    const okSlots = ok.wrapper.props.children as React.ReactNode[];
    const failedSlots = failed.wrapper.props.children as React.ReactNode[];
    expect(okSlots).toHaveLength(2);
    expect(failedSlots).toHaveLength(2);
    expect(okSlots[0]).toBeNull();
    expect(failedSlots[1]).toBe("proof-wizard");
    expect(ok.text).not.toContain(LIVE.stopRefreshFailed);
  });

  test("the refresh alert is a live region and its error text reaches 4.5:1 in every theme", () => {
    const { MobileV2StopDetailStateView } =
      require("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view");
    const { computeContrastRatio } =
      require("../../../apps/fieldops/src/mobile-a11y-audit") as typeof import("../../../apps/fieldops/src/mobile-a11y-audit");
    // The ratio helper reads hex only: lay a translucent token over the solid colour behind it.
    const over = (color: string, under: string) => {
      const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(color);
      if (!rgba) return color;
      const alpha = Number(rgba[4]);
      return `#${[1, 2, 3]
        .map((i) => Math.round(Number(rgba[i]) * alpha + parseInt(under.slice(2 * i - 1, 2 * i + 1), 16) * (1 - alpha)))
        .map((c) => c.toString(16).padStart(2, "0"))
        .join("")}`;
    };
    const errorMessage = "Test refresh error";
    for (const theme of Object.values(MOBILE_V2_THEMES)) {
      const wrapper = MobileV2StopDetailStateView({
        theme,
        locale: "en",
        rpc: { isLoading: false, isError: true, data: MOBILE_V2_PREVIEW_STOP, refetch: jest.fn(async () => undefined) },
        strings: LIVE,
        errorMessage,
        onOpenRoute: jest.fn(),
        children: "proof-wizard",
      });
      const tree = (wrapper.type as (props: unknown) => React.ReactNode)(wrapper.props);
      const alert = collectElements(tree).find((el) => el.props.accessibilityRole === "alert");
      // Android announces only a live region, as Toast does; iOS keeps the alert role.
      expect(alert?.props.accessibilityLiveRegion).toBe("assertive");
      const rowBackground = (alert!.props.style as { readonly backgroundColor: string }).backgroundColor;
      const detail = collectElements(alert!.props.children as React.ReactNode).find((el) => el.props.children === errorMessage);
      const textColor = (detail!.props.style as { readonly color: string }).color;
      for (const screen of [theme.bg, theme.surface]) {
        expect(computeContrastRatio(textColor, over(rowBackground, screen))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("showcase still renders the Today fixture with its single COD total", async () => {
    const { MobileV2TodayScreen } =
      require("../../../apps/fieldops/src/mobile-v2-today-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-today-screen");
    const fixture = routeFixture();
    const query = fieldopsRouteQuery(routeCtx(null), { fallback: fixture });
    expect(query.initialData).toBe(fixture);
    await expect(query.queryFn()).resolves.toBe(fixture);
    const text = collectText(MobileV2TodayScreen({ theme: THEME, ...fixture.today, blockers: MOBILE_V2_PREVIEW_TODAY.blockers }));
    expect(text).toContain(MOBILE_V2_PREVIEW_TODAY.activeStop!.customer);
    expect(text).toContain(formatMobileV2CurrencyCompact(MOBILE_V2_PREVIEW_TODAY.codExpected, MOBILE_V2_PREVIEW_TODAY.codCurrency));
  });
});

test("the stop refresh message exists in English and Arabic", () => {
  expect(EN_STRINGS.liveReads.stopRefreshFailed.length).toBeGreaterThan(0);
  expect(AR_STRINGS.liveReads.stopRefreshFailed).not.toBe(EN_STRINGS.liveReads.stopRefreshFailed);
});

// #600 slice 7: the map's active-stop COD chip and the COD ledger never
// add COD in different currencies together. The showcase (fixtures)
// still renders.

import * as React from "react";

import { projectMobileV2RouteMap } from "../../../apps/fieldops/src/mobile-v2-tasks-views";
import type { MobileV2RouteStop } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import type { MobileV2CodLedgerStop } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import {
  formatMobileV2CurrencyCompact,
  resolveMobileV2CodHandover,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { MOBILE_V2_PREVIEW_ROUTE } from "../../../apps/fieldops/src/fixtures";
import { MOBILE_V2_PREVIEW_COD_LEDGER } from "../../../apps/fieldops/src/fixtures/mobile-v2-cod-ledger-fixtures";

const THEME = MOBILE_V2_THEMES.hivis;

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
function collectText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isElement(node)) {
    const listProps = node.props as {
      readonly data?: ReadonlyArray<unknown>;
      readonly renderItem?: (input: { readonly item: unknown }) => React.ReactNode;
      readonly ListHeaderComponent?: React.ReactNode;
      readonly ListFooterComponent?: React.ReactNode;
    };
    if (Array.isArray(listProps.data) && typeof listProps.renderItem === "function") {
      return [
        listProps.ListHeaderComponent,
        ...listProps.data.map((item) => listProps.renderItem?.({ item })),
        listProps.ListFooterComponent,
      ].map(collectText).join("");
    }
  }
  // The account kit's rows are read as drawn.
  if (isElement(node) && typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return collectText((node.type as (props: unknown) => React.ReactNode)(node.props));
  if (isElement(node)) return `${collectText(node.props.children)}|`;
  return "";
}

function findByTestId(node: React.ReactNode, testID: string): ShallowElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findByTestId(child, testID);
      if (match) return match;
    }
    return undefined;
  }
  if (!isElement(node)) return undefined;
  const listProps = node.props as {
    readonly data?: ReadonlyArray<unknown>;
    readonly renderItem?: (input: { readonly item: unknown }) => React.ReactNode;
    readonly ListHeaderComponent?: React.ReactNode;
    readonly ListFooterComponent?: React.ReactNode;
  };
  if (Array.isArray(listProps.data) && typeof listProps.renderItem === "function") {
    const listChildren = [
      listProps.ListHeaderComponent,
      ...listProps.data.map((item) => listProps.renderItem?.({ item })),
      listProps.ListFooterComponent,
    ];
    for (const child of listChildren) {
      const match = findByTestId(child, testID);
      if (match) return match;
    }
    return undefined;
  }
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return findByTestId((node.type as (props: unknown) => React.ReactNode)(node.props), testID);
  return node.props.testID === testID ? node : findByTestId(node.props.children, testID);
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

const MIXED_ROWS: ReadonlyArray<MobileV2RouteStop> = [
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000081", seq: 1, status: "current", cod: 100, codCurrency: "AED" }),
  routeStop({ id: "stop:00000000-0000-4000-8000-000000000082", seq: 2, status: "pending", cod: 70, codCurrency: "SAR" }),
];

function ledgerStop(n: number, amount: number, currency: string, state: MobileV2CodLedgerStop["state"]): MobileV2CodLedgerStop {
  return { id: `TEST-008${n}`, seq: n, customer: `Test Recipient ${n}`, amount, currency, state };
}

// Paid and pending stops in two currencies: 100 AED (60 paid) and 120 SAR (50 paid).
const MIXED_LEDGER: ReadonlyArray<MobileV2CodLedgerStop> = [
  ledgerStop(1, 60, "AED", "paid"),
  ledgerStop(2, 40, "AED", "pending"),
  ledgerStop(3, 50, "SAR", "paid"),
  ledgerStop(4, 70, "SAR", "pending"),
];

function loadLedger() {
  return require("../../../apps/fieldops/src/mobile-v2-cod-ledger-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-cod-ledger-screen");
}

function mapText(active: ReturnType<typeof projectMobileV2RouteMap>["active"], upcoming: ReturnType<typeof projectMobileV2RouteMap>["upcoming"]) {
  const { MobileV2MapScreen } =
    require("../../../apps/fieldops/src/mobile-v2-map-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-map-screen");
  return collectText(
    MobileV2MapScreen({
      theme: THEME,
      routeId: "TEST-ROUTE",
      pendingCount: upcoming.length,
      distanceLeftKm: 0,
      alerts: [],
      upcoming,
      active,
    }),
  );
}

describe("FieldOps COD per currency on the map and the ledger (#600 slice 7)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockNativeModules();
  });

  test("the map stops keep each stop's own COD currency", () => {
    const view = projectMobileV2RouteMap(MIXED_ROWS, "TEST-ROUTE");
    expect(view.active?.codCurrency).toBe("AED");
    expect(view.upcoming.map((s) => s.codCurrency)).toEqual(["AED", "SAR"]);
  });

  test("the map's active-stop chip uses the stop's currency, not the route's", () => {
    const view = projectMobileV2RouteMap(MIXED_ROWS, "TEST-ROUTE");
    const text = mapText(view.active, view.upcoming);
    expect(text).toContain(formatMobileV2CurrencyCompact(100, "AED", { grouped: false }));
    expect(text).not.toContain(formatMobileV2CurrencyCompact(100, "SAR", { grouped: false }));
  });

  test("two currencies in the ledger give one total per currency, never one sum", () => {
    const totals = loadLedger().projectMobileV2CodLedgerTotals(MIXED_LEDGER, "SAR");
    expect(totals).toEqual([
      { currency: "AED", collected: 60, expected: 100, armedExpected: 60 },
      { currency: "SAR", collected: 50, expected: 120, armedExpected: 50 },
    ]);
    expect(totals.some((t) => t.expected === 220 || t.collected === 110)).toBe(false);
  });

  test("one currency in the ledger still gives a single total", () => {
    const single = MIXED_LEDGER.filter((s) => s.currency === "SAR");
    expect(loadLedger().projectMobileV2CodLedgerTotals(single, "AED")).toEqual([
      { currency: "SAR", collected: 50, expected: 120, armedExpected: 50 },
    ]);
    // A stop without its own currency uses the screen currency.
    const bare = single.map((s) => ({ id: s.id, seq: s.seq, customer: s.customer, amount: s.amount, state: s.state }));
    expect(loadLedger().projectMobileV2CodLedgerTotals(bare, "AED").map((t) => t.currency)).toEqual(["AED"]);
  });

  test("a mixed-currency route has no cash handover to submit", () => {
    const totals = loadLedger().projectMobileV2CodLedgerTotals(MIXED_LEDGER, "SAR");
    expect(resolveMobileV2CodHandover(totals, { amount: 220, currency: "SAR" })).toBeNull();
  });

  test("a single-currency handover keeps the currency and rounds down its expected amount", () => {
    const stops = [ledgerStop(1, 60.75, "AED", "paid")];
    const totals = loadLedger().projectMobileV2CodLedgerTotals(stops, "SAR");
    expect(resolveMobileV2CodHandover(totals, { amount: 90, currency: "SAR" })).toEqual({
      amount: 60,
      currency: "AED",
    });
  });

  test("a handover with no COD stops uses the cash-drop fallback", () => {
    const totals = loadLedger().projectMobileV2CodLedgerTotals([], "SAR");
    expect(resolveMobileV2CodHandover(totals, { amount: 90.75, currency: "SAR" })).toEqual({
      amount: 90,
      currency: "SAR",
    });
  });

  test("the ledger shows each currency's totals and each stop in its own currency, never a sum", () => {
    const { MobileV2CodLedgerScreen, projectMobileV2CodLedgerTotals } = loadLedger();
    const text = collectText(
      MobileV2CodLedgerScreen({
        theme: THEME,
        timeZone: null,
        collected: 0,
        expected: 0,
        codTotals: projectMobileV2CodLedgerTotals(MIXED_LEDGER, "SAR"),
        stops: MIXED_LEDGER,
        currency: "SAR",
      }),
    );
    for (const [amount, currency] of [[100, "AED"], [60, "AED"], [40, "AED"], [120, "SAR"], [50, "SAR"], [70, "SAR"]] as const) {
      expect(text).toContain(formatMobileV2CurrencyCompact(amount, currency));
    }
    for (const sum of [220, 110]) {
      expect(text).not.toContain(formatMobileV2CurrencyCompact(sum, "SAR"));
      expect(text).not.toContain(formatMobileV2CurrencyCompact(sum, "AED"));
    }
    // The AED stops are not labelled with the screen currency.
    expect(text).not.toContain(formatMobileV2CurrencyCompact(40, "SAR"));
  });

  test.each([
    ["English", "en", EN_STRINGS],
    ["Arabic", "ar", AR_STRINGS],
  ] as const)("the mixed-currency ledger shows the %s recovery notice before handover", (_language, locale, strings) => {
    const { MobileV2CodLedgerScreen, projectMobileV2CodLedgerTotals } = loadLedger();
    const screen = MobileV2CodLedgerScreen({
      theme: THEME,
      locale,
      timeZone: null,
      collected: 0,
      expected: 0,
      codTotals: projectMobileV2CodLedgerTotals(MIXED_LEDGER, "SAR"),
      stops: MIXED_LEDGER,
    });
    const notice = findByTestId(screen, "mobile-v2-cod-ledger-mixed-currency-notice");
    expect(notice?.props.accessibilityRole).toBe("alert");
    expect(notice?.props.accessibilityLiveRegion).toBe("assertive");
    expect(collectText(notice?.props.children)).toContain(strings.liveReads.codMixedCurrencyHandover);
  });

  test("the ledger with one currency keeps a single total and shows no handover notice", () => {
    const { MobileV2CodLedgerScreen, projectMobileV2CodLedgerTotals } = loadLedger();
    const stops = MIXED_LEDGER.filter((s) => s.currency === "AED");
    const total = projectMobileV2CodLedgerTotals(stops, "SAR")[0]!;
    const screen = MobileV2CodLedgerScreen({
      theme: THEME,
      timeZone: null,
      collected: total.collected,
      expected: total.expected,
      armedExpected: total.armedExpected,
      stops,
      currency: total.currency,
    });
    const text = collectText(screen);
    expect(findByTestId(screen, "mobile-v2-cod-ledger-mixed-currency-notice")).toBeUndefined();
    expect(text).toContain(`${total.expected.toLocaleString()}|`);
    expect(text).toContain(formatMobileV2CurrencyCompact(40, "AED"));
    expect(text).not.toContain(formatMobileV2CurrencyCompact(40, "SAR"));
  });

  test("showcase still renders the map and ledger fixtures", () => {
    const route = MOBILE_V2_PREVIEW_ROUTE;
    const mapFixtureText = mapText(route.mapActive, route.mapUpcoming, route.currency);
    expect(mapFixtureText).toContain(route.mapActive.customer);
    expect(mapFixtureText).toContain(formatMobileV2CurrencyCompact(route.mapActive.cod, route.currency, { grouped: false }));

    const { MobileV2CodLedgerScreen, projectMobileV2CodLedgerTotals } = loadLedger();
    const ledger = MOBILE_V2_PREVIEW_COD_LEDGER;
    expect(projectMobileV2CodLedgerTotals(ledger.stops, ledger.currency).map((t) => t.currency)).toEqual([ledger.currency]);
    const ledgerText = collectText(
      MobileV2CodLedgerScreen({
        theme: THEME,
        timeZone: null,
        collected: ledger.collected,
        expected: ledger.expected,
        stops: ledger.stops,
        currency: ledger.currency,
      }),
    );
    expect(ledgerText).toContain(`${ledger.expected.toLocaleString()}|`);
    expect(ledgerText).toContain(ledger.stops[0]!.customer);
    expect(ledgerText).toContain(formatMobileV2CurrencyCompact(ledger.stops[0]!.amount, ledger.currency));
  });

  // #1279: mixed-currency routes hand over each recorded currency separately.
  test.each([
    ["English", EN_STRINGS, "separately"],
    ["Arabic", AR_STRINGS, "على حدة"],
  ] as const)("a mixed-currency route resolves each recorded currency individually and its %s notice guides per-currency handover", (_locale, strings, phrase) => {
    const totals = loadLedger().projectMobileV2CodLedgerTotals(MIXED_LEDGER, "SAR");
    expect(resolveMobileV2CodHandover(totals, { amount: 220, currency: "SAR" })).toBeNull();
    expect(resolveMobileV2CodHandover(totals, { amount: 220, currency: "SAR" }, "AED")).toEqual({
      amount: 100,
      currency: "AED",
    });
    expect(resolveMobileV2CodHandover(totals, { amount: 220, currency: "SAR" }, "SAR")).toEqual({
      amount: 120,
      currency: "SAR",
    });
    expect(strings.liveReads.codMixedCurrencyHandover).toContain(phrase);
  });

  test("the Arabic mixed-currency warning is translated, not the English text", () => {
    expect(AR_STRINGS.liveReads.codMixedCurrencyHandover).not.toBe(EN_STRINGS.liveReads.codMixedCurrencyHandover);
    expect(AR_STRINGS.liveReads.codMixedCurrencyHandover).toMatch(/[\u0600-\u06FF]/);
  });
});

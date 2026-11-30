// #1110 and #1111: the FieldOps V2 COD ledger summary on the chrome hero.
// Its labels come from the catalogs, and its variance value is readable
// (WCAG 2.2 AA 1.4.3, 4.5:1) on chrome in the light and dark themes.

import * as React from "react";

import { computeContrastRatio } from "../../../apps/fieldops/src/mobile-a11y-audit";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { formatMobileV2CurrencyCompact } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES, type MobileV2Theme } from "../../../apps/fieldops/src/mobile-v2-themes";
import type { MobileV2CodLedgerScreenProps } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";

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
  readonly props: { readonly children?: React.ReactNode } & Record<string, unknown>;
}

function isElement(node: unknown): node is ShallowElement {
  return node !== null && typeof node === "object" && "props" in node && "type" in node;
}

// Shallow walk: every element whose only child is a string, in tree order.
function textElements(node: React.ReactNode, out: ShallowElement[] = []): ShallowElement[] {
  if (Array.isArray(node)) node.forEach((child) => textElements(child, out));
  else if (isElement(node)) {
    if (typeof node.props.children === "string") out.push(node);
    else textElements(node.props.children, out);
  }
  return out;
}

function loadLedger() {
  return require("../../../apps/fieldops/src/mobile-v2-cod-ledger-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-cod-ledger-screen");
}

function renderSummary(theme: MobileV2Theme, locale: string, extra: Partial<MobileV2CodLedgerScreenProps>) {
  const { MobileV2CodLedgerScreen } = loadLedger();
  return textElements(MobileV2CodLedgerScreen({ theme, locale, collected: 0, expected: 0, stops: [], currency: "SAR", ...extra }));
}

function findValue(elements: ReadonlyArray<ShallowElement>, text: string): ShallowElement {
  const match = elements.find((e) => e.props.children === text);
  if (!match) throw new Error(`no text element reads ${text}`);
  return match;
}

describe("FieldOps V2 COD ledger summary (#1110, #1111)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockNativeModules();
  });

  test("the Arabic summary shows the Arabic Collected, Expected and Variance labels", () => {
    expect(AR_STRINGS.codLedger).toEqual({ collected: "المحصّل", expected: "المتوقع", variance: "الفرق" });
    expect(EN_STRINGS.codLedger).toEqual({ collected: "Collected", expected: "Expected", variance: "Variance" });
    const texts = renderSummary(MOBILE_V2_THEMES.light, "ar", {}).map((e) => e.props.children);
    expect(texts.slice(0, 6)).toEqual(["المحصّل", "0", "المتوقع", "0", "الفرق", "0"]);
    for (const english of ["Collected", "Expected", "Variance"]) expect(texts).not.toContain(english);
  });

  // Each variance value differs from the Collected and Expected values beside it.
  const BALANCED = { collected: 40, expected: 100, armedExpected: 40 };
  const SHORT = { collected: 30, expected: 100, armedExpected: 40 };
  const MIXED = {
    codTotals: [
      { currency: "AED", collected: 60, expected: 100, armedExpected: 60 },
      { currency: "SAR", collected: 50, expected: 120, armedExpected: 40 },
    ],
  };
  const CASES = [
    ["balanced", BALANCED, "0"],
    ["short", SHORT, (-10).toLocaleString()],
    ["balanced mixed-currency", MIXED, formatMobileV2CurrencyCompact(0, "AED")],
    ["over mixed-currency", MIXED, `+${formatMobileV2CurrencyCompact(10, "SAR")}`],
  ] as const;

  test.each((["light", "dark"] as const).flatMap((key) => CASES.map(([state, extra, value]) => [key, state, extra, value] as const)))(
    "the %s theme shows the %s variance in a colour that reaches 4.5:1 on chrome",
    (key, _state, extra, value) => {
      const theme = MOBILE_V2_THEMES[key];
      const variance = findValue(renderSummary(theme, "ar", extra), value);
      const color = (variance.props.style as { readonly color?: string }).color ?? "";
      expect(color).toBe(theme.onChrome);
      expect(computeContrastRatio(color, theme.chrome)).toBeGreaterThanOrEqual(4.5);
      // The sign or the zero, not colour, tells the state; RTL keeps it in place.
      expect(variance.props.dir).toBe("ltr");
    },
  );
});

/** @jest-environment jsdom */
// #1300: at 320 dp the Today stat row (ETA finish, Distance, COD due) did not wrap, and with
// open stops in several currencies the joined COD totals could run past the screen edge.
// The row now wraps, the COD column shrinks to the line, and each currency total is its own
// item, so a line breaks between amounts and never inside one.
// React Native is replaced by host components that render their props as data attributes.
// jsdom computes no layout, so these checks read the style props that make the row wrap;
// the live 320 dp check on DEV is still needed.
import * as React from "react";
import { render } from "@testing-library/react";

import { formatMobileV2CurrencyCompact } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import type { MobileV2TodayScreenProps } from "../../../apps/fieldops/src/mobile-v2-today-screen";

// The screen must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

type Style = Record<string, unknown>;
type HostProps = {
  readonly children?: unknown;
  readonly style?: unknown;
  readonly contentContainerStyle?: unknown;
  readonly numberOfLines?: number;
};

const NARROW = { width: 320, height: 640, scale: 1, fontScale: 1 };

function flattenStyle(style: unknown): Style {
  if (typeof style === "function") return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style !== null && typeof style === "object" ? { ...(style as Style) } : {};
}

function host(name: string) {
  return function NativeHost({ children, style, contentContainerStyle, numberOfLines }: HostProps): React.ReactElement {
    const content = typeof children === "function" ? (children as (state: { pressed: boolean }) => unknown)({ pressed: false }) : children;
    return React.createElement(
      "div",
      {
        "data-host": name,
        "data-lines": numberOfLines,
        "data-style": JSON.stringify(flattenStyle(name === "ScrollView" ? [{ width: NARROW.width }, contentContainerStyle] : style)),
      },
      content as React.ReactNode,
    );
  };
}

const mockNative = () => ({
  Dimensions: { get: () => NARROW },
  Pressable: host("Pressable"),
  ScrollView: host("ScrollView"),
  StyleSheet: { create: (styles: object) => styles, flatten: flattenStyle, hairlineWidth: 1 },
  Text: host("Text"),
  TextInput: host("TextInput"),
  View: host("View"),
  useWindowDimensions: () => NARROW,
});

const mockSvg = () => ({ __esModule: true, default: host("Svg"), Circle: host("Circle") });

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  jest.doMock("react-native-svg", mockSvg);
  for (const pkg of ["react-native", "react-native-svg"]) {
    try {
      jest.doMock(require.resolve(`../../../apps/fieldops/node_modules/${pkg}`), pkg === "react-native" ? mockNative : mockSvg);
    } catch {
      // With hoisted dependencies, the module-name mock covers the screen.
    }
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
});

const BASE: MobileV2TodayScreenProps = {
  theme: MOBILE_V2_THEMES.hivis,
  done: 4,
  total: 18,
  pending: 14,
  failed: 0,
  slaRisk: 0,
  etaFinish: "18:40",
  distanceKm: 124.5,
  codExpected: 1250,
  codCurrency: "SAR",
  blockers: [],
  activeStop: null,
};

// Synthetic totals in three currencies; together they are wider than a 320 dp card.
const MIXED = [
  { currency: "SAR", amount: 12450 },
  { currency: "AED", amount: 3780 },
  { currency: "KWD", amount: 965 },
] as const;

function renderToday(props: Partial<MobileV2TodayScreenProps>): HTMLElement {
  const { MobileV2TodayScreen } =
    require("../../../apps/fieldops/src/mobile-v2-today-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-today-screen");
  return render(React.createElement(MobileV2TodayScreen, { ...BASE, ...props })).container;
}

function styleOf(element: Element | null): Style {
  return JSON.parse(element?.getAttribute("data-style") ?? "{}") as Style;
}

// The Text that shows exactly one amount, with or without its trailing separator.
function amountText(container: HTMLElement, amount: string): HTMLElement {
  const matches = Array.from(container.querySelectorAll<HTMLElement>('[data-host="Text"]')).filter(
    (el) => (el.textContent ?? "").replace(/ ·$/, "") === amount,
  );
  expect(matches).toHaveLength(1);
  return matches[0];
}

// Amount -> amount row -> COD column -> stat row (ETA finish, Distance, COD due).
function statRow(amount: HTMLElement): HTMLElement {
  const row = amount.parentElement!.parentElement!.parentElement!;
  expect(row.children).toHaveLength(3);
  return row;
}

describe("FieldOps V2 Today stat row at 320 dp (#1300)", () => {
  test("with three currencies, the row wraps and each amount stays whole", () => {
    const container = renderToday({ codExpected: null, codTotals: MIXED });
    const amounts = MIXED.map((t) => amountText(container, formatMobileV2CurrencyCompact(t.amount, t.currency)));
    const amountRow = amounts[0].parentElement!;
    const codColumn = amountRow.parentElement!;
    expect(styleOf(statRow(amounts[0])).flexWrap).toBe("wrap");
    // The COD column may shrink to the line width, so its amounts wrap instead of overflowing.
    expect(styleOf(codColumn).flexShrink).toBe(1);
    expect(styleOf(amountRow).flexWrap).toBe("wrap");
    expect(styleOf(amountRow).direction).toBe("ltr");
    for (const amount of amounts) {
      expect(amount.parentElement).toBe(amountRow);
      // No line limit, so an amount is never cut off with an ellipsis.
      expect(amount.getAttribute("data-lines")).toBeNull();
    }
    // The amounts keep the size of the other two values in the row.
    for (const amount of amounts) expect(styleOf(amount).fontSize).toBe(16);
  });

  test("with one currency, the COD due line shows the single total as before", () => {
    const container = renderToday({});
    const amount = amountText(container, formatMobileV2CurrencyCompact(1250, "SAR"));
    expect(amount.textContent).toBe(formatMobileV2CurrencyCompact(1250, "SAR"));
    expect(styleOf(amount).fontSize).toBe(16);
    expect(styleOf(statRow(amount)).flexWrap).toBe("wrap");
  });
});

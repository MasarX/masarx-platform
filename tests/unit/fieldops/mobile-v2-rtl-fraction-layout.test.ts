/** @jest-environment jsdom */
// #1960: FieldOps progress fractions (picked/expected, done/total, step/total,
// count/capacity, scanned/total, EOR delivered/total, and recon/receive sheet
// counters) must keep numerator -> "/" -> denominator visual order in Arabic
// RTL (ar-SA and ar-AE) as well as English LTR. A split flex-row of separate
// Text nodes mirrors under dir="rtl" into "/expected picked" (e.g. "/11" or
// "/١١"). Verified on the react-native-web DOM tree and via a class-wide
// source guard over apps/fieldops/src/mobile-v2-*.tsx.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { cleanup, render, within } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MOBILE_V2_PREVIEW_PICKUPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-pickups-fixtures";
import { MOBILE_V2_PREVIEW_TRIPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-trips-fixtures";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MobileV2BayDetailScreen } from "../../../apps/fieldops/src/mobile-v2-bay-detail-screen";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import { MobileV2LoaderTodayScreen } from "../../../apps/fieldops/src/mobile-v2-loader-today-screen";
import { MobileV2PickupDetailScreen } from "../../../apps/fieldops/src/mobile-v2-pickup-detail-screen";
import { MobileV2EODReconSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-eod-recon";
import { MobileV2ReceiveSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-receive";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TodayScreen } from "../../../apps/fieldops/src/mobile-v2-today-screen";
import { MobileV2TripDetailScreen } from "../../../apps/fieldops/src/mobile-v2-trips-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
// Use inline require("node:path") because jest.mock() is hoisted above imports.
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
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

const theme = MOBILE_V2_THEMES.hivis;
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

const LOCALES = [
  {
    locale: "ar-SA",
    rootDir: "rtl",
    one: "١",
    two: "٢",
    three: "٣",
    four: "٤",
    five: "٥",
    seven: "٧",
    eight: "٨",
    nine: "٩",
    twelve: "١٢",
    fourteen: "١٤",
    seventeen: "١٧",
    twenty: "٢٠",
    twentyOne: "٢١",
    strings: AR_STRINGS,
  },
  {
    locale: "ar-AE",
    rootDir: "rtl",
    one: "1",
    two: "2",
    three: "3",
    four: "4",
    five: "5",
    seven: "7",
    eight: "8",
    nine: "9",
    twelve: "12",
    fourteen: "14",
    seventeen: "17",
    twenty: "20",
    twentyOne: "21",
    strings: AR_STRINGS,
  },
  {
    locale: "en",
    rootDir: "ltr",
    one: "1",
    two: "2",
    three: "3",
    four: "4",
    five: "5",
    seven: "7",
    eight: "8",
    nine: "9",
    twelve: "12",
    fourteen: "14",
    seventeen: "17",
    twenty: "20",
    twentyOne: "21",
    strings: EN_STRINGS,
  },
] as const;

function renderInLocale(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale,
        direction: localeDirectionDefault(locale),
      },
      children: child,
    }),
  );
}

/**
 * Assert that a progress fraction renders as a single dir="ltr" Text element
 * whose direct text node holds the numerator before a nested denominator span.
 * This rejects the #1960 split-flex-row layout where two sibling Text nodes
 * mirror under dir="rtl" into "/expected picked".
 */
function expectSingleLtrFraction(
  container: HTMLElement,
  expectedRootDir: "ltr" | "rtl",
  numerator: string,
  denominatorText: string,
): void {
  const root = container.querySelector("[lang]");
  expect(root?.getAttribute("dir")).toBe(expectedRootDir);

  const expectedFull = `${numerator}${denominatorText}`;
  const matches = Array.from(container.querySelectorAll<HTMLElement>('[dir="ltr"]')).filter(
    (el) => el.textContent === expectedFull,
  );
  expect(matches.length).toBeGreaterThanOrEqual(1);

  const fractionEl = matches[0]!;
  // Direct childNodes: [Text(numerator), Element(denominatorText)] — never
  // split across sibling flex items.
  const childNodes = Array.from(fractionEl.childNodes);
  expect(childNodes).toHaveLength(2);
  expect(childNodes[0]!.nodeType).toBe(Node.TEXT_NODE);
  expect(childNodes[0]!.textContent).toBe(numerator);
  expect(childNodes[1]!.nodeType).toBe(Node.ELEMENT_NODE);
  expect(childNodes[1]!.textContent).toBe(denominatorText);
}

afterEach(cleanup);

describe("FieldOps V2 RTL fraction counter layout (#1960)", () => {
  test.each(LOCALES)(
    "pickup detail hero renders picked/expected as one LTR fraction in $locale (1/1 and 1/3)",
    ({ locale, rootDir, one, three }) => {
      const completed = renderInLocale(
        locale,
        React.createElement(MobileV2PickupDetailScreen, {
          theme,
          locale,
          pickup: { ...MOBILE_V2_PREVIEW_PICKUPS[0]!, picked: 1, expectedQty: 1, status: "done" },
          onGo: noop,
          onCall: noop,
          onWhatsApp: noop,
        }),
      );
      expectSingleLtrFraction(completed.container, rootDir, one, `/${one}`);
      completed.unmount();

      const partial = renderInLocale(
        locale,
        React.createElement(MobileV2PickupDetailScreen, {
          theme,
          locale,
          pickup: { ...MOBILE_V2_PREVIEW_PICKUPS[0]!, picked: 1, expectedQty: 3, status: "pending" },
          onGo: noop,
          onCall: noop,
          onWhatsApp: noop,
        }),
      );
      expectSingleLtrFraction(partial.container, rootDir, one, `/${three}`);
    },
  );

  test.each(LOCALES)(
    "today hero renders done/total as one LTR fraction in $locale",
    ({ locale, rootDir, three, eight }) => {
      const view = renderInLocale(
        locale,
        React.createElement(MobileV2TodayScreen, {
          theme,
          locale,
          done: 3,
          total: 8,
          pending: 4,
          failed: 1,
          slaRisk: 0,
          etaFinish: "17:40",
          distanceKm: 12,
          codExpected: 150,
          codCurrency: "SAR",
          blockers: [],
          activeStop: null,
        }),
      );
      expectSingleLtrFraction(view.container, rootDir, three, `/${eight}`);
    },
  );

  test.each(LOCALES)(
    "trip detail hero renders step/total as one LTR fraction in $locale",
    ({ locale, rootDir, two, seven }) => {
      const view = renderInLocale(
        locale,
        React.createElement(MobileV2TripDetailScreen, {
          theme,
          locale,
          trip: { ...MOBILE_V2_PREVIEW_TRIPS[0]!, stage: "loading" },
        }),
      );
      expectSingleLtrFraction(view.container, rootDir, two, `/${seven}`);
    },
  );

  test.each(LOCALES)(
    "loader today hero renders scanned/total as one LTR fraction in $locale",
    ({ locale, rootDir, five, nine }) => {
      const view = renderInLocale(
        locale,
        React.createElement(MobileV2LoaderTodayScreen, {
          theme,
          locale,
          waveLabel: "W-1",
          cutOff: "07:30",
          coldChainCount: 1,
          liveRoutes: 2,
          totalParcels: 9,
          scannedParcels: 5,
          driversWaiting: 1,
          quickActions: [],
          drivers: [],
        }),
      );
      expectSingleLtrFraction(view.container, rootDir, five, `/${nine}`);
    },
  );

  test.each(LOCALES)(
    "bay detail hero renders count/capacity as one LTR fraction in $locale",
    ({ locale, rootDir, fourteen, twenty }) => {
      const view = renderInLocale(
        locale,
        React.createElement(MobileV2BayDetailScreen, {
          theme,
          locale,
          bayId: "B-04",
          bayLabel: "North",
          routeId: null,
          transfer: false,
          exception: false,
          count: 14,
          capacity: 20,
          recent: [],
        }),
      );
      expectSingleLtrFraction(view.container, rootDir, fourteen, `/${twenty}`);
    },
  );

  test.each(LOCALES)(
    "end-of-route FxMetric pins numeric delivered/total fraction LTR while keeping Arabic mismatch unit RTL in $locale",
    ({ locale, rootDir, twelve, seventeen, twentyOne, strings }) => {
      const view = renderInLocale(
        locale,
        React.createElement(MobileV2EorScreen, {
          theme,
          locale,
          summary: { delivered: 17, failed: 3, total: 21 },
          checklist: [],
          checked: new Set<string>(),
          onToggle: noop,
          lastRecon: {
            decisionLogId: "test-recon",
            state: "with_variances",
            submittedAt: null,
            parcelsCount: 20,
            mismatchCount: 12,
            cashDeclared: 0,
            cashCounted: 0,
            cashVariance: 0,
            walletStatus: "synced",
          },
        }),
      );

      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(rootDir);

      const totalUnitEl = Array.from(view.container.querySelectorAll<HTMLElement>("*")).find(
        (el) => el.childElementCount === 0 && el.textContent === `/${twentyOne}`,
      );
      expect(totalUnitEl).toBeDefined();
      expect(totalUnitEl!.getAttribute("dir")).toBe("ltr");

      const fractionRow = totalUnitEl!.parentElement!;
      expect(fractionRow.getAttribute("dir")).toBe("ltr");
      expect(Array.from(fractionRow.children).map((el) => el.textContent)).toEqual([
        seventeen,
        `/${twentyOne}`,
      ]);

      // Localized mismatch unit ("/12 mismatches" / "/١٢ غير مطابقة") must NOT
      // force dir="ltr" onto its row so Arabic text keeps RTL reading order.
      const mismatchText = strings.eor.mismatchUnitMany.replace("{count}", twelve);
      const mismatchEl = Array.from(view.container.querySelectorAll<HTMLElement>("*")).find(
        (el) => el.childElementCount === 0 && el.textContent === mismatchText,
      );
      expect(mismatchEl).toBeDefined();
      expect(mismatchEl!.parentElement!.getAttribute("dir")).not.toBe("ltr");
    },
  );

  test.each(LOCALES)(
    "EOD recon and receive sheets pin their inline fractions LTR in $locale",
    ({ locale, rootDir, four, seven, nine, twelve }) => {
      const recon = renderInLocale(
        locale,
        React.createElement(MobileV2EODReconSheet, {
          theme,
          visible: true,
          onClose: noop,
          onConfirm: noop,
          rows: [{ id: "in", label: "Inbound", count: 7, expected: 9, tone: "warning" }],
        }),
      );
      const counted = within(recon.container).getByText(`${seven} / ${nine}`);
      expect(counted.closest("[dir]")?.getAttribute("dir")).toBe("ltr");
      recon.unmount();

      const receive = renderInLocale(
        locale,
        React.createElement(MobileV2ReceiveSheet, {
          theme,
          visible: true,
          onClose: noop,
          supplier: "SUP-1",
          onSupplierChange: noop,
          expectedCount: 12,
          scannedCount: 4,
          onScanParcel: noop,
          onConfirm: noop,
          missingCount: 8,
          surplusCount: 0,
          verifiedCount: 4,
        }),
      );
      expectSingleLtrFraction(receive.container, rootDir, four, `/${twelve}`);
    },
  );

  test("no FieldOps V2 screen splits a slash fraction across sibling Text nodes in an unpinned flex row", () => {
    const srcDir = path.resolve(__dirname, "../../../apps/fieldops/src");
    const files = fs
      .readdirSync(srcDir)
      .filter((name) => name.startsWith("mobile-v2-") && name.endsWith(".tsx"))
      .sort();
    const splitRowFraction =
      /<View\s+style=\{\{\s*flexDirection:\s*["']row["'][^}]*\}\}>\s*<Text[\s\S]{0,600}<\/Text>\s*<Text[\s\S]{0,400}>[\s\r\n]*\/\{/g;
    const offenders: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(srcDir, file), "utf8");
      for (const match of source.matchAll(splitRowFraction)) {
        if (!/direction:\s*["']ltr["']/.test(match[0])) {
          offenders.push(file);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

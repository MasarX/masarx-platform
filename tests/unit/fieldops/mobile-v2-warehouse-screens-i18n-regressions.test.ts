/** @jest-environment jsdom */
// #302 review regressions for the six warehouse, loader, dock and bay screens
// (NO_GO on PR #2127 at dc9fcfb1). Each case uses only interfaces that existed
// at dc9fcfb1, so on that commit it fails for the finding's own reason, not a
// type error:
// - the loader home showed the resolver's fixed English tile text in Arabic;
// - the inbound dock chip showed the row's English stage text over the catalog;
// - clock times kept Latin digits in Arabic-Indic locales;
// - added catalog keys repeated existing values and a hard-coded kg unit;
// - screens kept copies of the shared ETA and parcel-count helpers;
// - callers rendered the screens without the display locale.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  createFieldOpsTimeFormatter,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MobileV2InboundDockScreen,
  type MobileV2InboundTruck,
} from "../../../apps/fieldops/src/mobile-v2-inbound-dock-screen";
import {
  MobileV2LoaderTodayScreen,
  type MobileV2LoaderQuickAction,
} from "../../../apps/fieldops/src/mobile-v2-loader-today-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Path: Shape, Rect: Shape, G: Shape };
});

const APP_SRC = resolve(__dirname, "../../../apps/fieldops/src");
const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
// Bare `ar` and `ar-SA` show Arabic-Indic digits; `ar-AE` shows Latin digits.
const ARABIC_LOCALES = ["ar-SA", "ar", "ar-AE"] as const;
const SCREENS = [
  "mobile-v2-bay-board-screen.tsx",
  "mobile-v2-bay-detail-screen.tsx",
  "mobile-v2-inbound-dock-screen.tsx",
  "mobile-v2-loader-manifest-screen.tsx",
  "mobile-v2-loader-today-screen.tsx",
  "mobile-v2-manifest-detail-screen.tsx",
] as const;

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale: locale as MobileV2LocaleCode,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: child,
    }),
  );
}

function leafTexts(): string[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>("*"))
    .filter((el) => el.childElementCount === 0)
    .map((el) => el.textContent ?? "")
    .filter((text) => text.length > 0);
}

function latinWords(): string[] {
  const labels = Array.from(document.body.querySelectorAll("[aria-label]")).map(
    (el) => el.getAttribute("aria-label") ?? "",
  );
  return [...leafTexts(), ...labels].filter((value) => /[A-Za-z]{2,}/.test(value));
}

function clock(locale: string, hours: number, minutes: number): string {
  return createFieldOpsTimeFormatter(locale, "UTC").format(new Date(Date.UTC(2000, 0, 1, hours, minutes)));
}

afterEach(cleanup);

describe("loader home quick-action tiles never show the resolver's English text (#2127 finding 1)", () => {
  // migration 202605281800_fieldops_mobile_v2_warehouse_loader_readback_v1.sql:582-589
  const SERVER_ROWS: ReadonlyArray<MobileV2LoaderQuickAction> = [
    { id: "loader-scan", icon: "scan", label: "Scan-out", sub: "Induct parcels" },
    { id: "loader-manifest", icon: "list", label: "Manifest", sub: "Route manifest" },
    { id: "bay-board", icon: "package", label: "Bay board", sub: "Driver queue - cages" },
    { id: "inbound", icon: "truck", label: "Inbound dock", sub: "Arrivals" },
    { id: "hold", icon: "flag", label: "Hold queue", sub: "Exceptions" },
    { id: "sync", icon: "cloud-up", label: "Sync", sub: "Outbox" },
  ];

  test.each(ARABIC_LOCALES)("%s shows Arabic catalog tiles for the server's English rows", (locale) => {
    renderIn(
      locale,
      React.createElement(MobileV2LoaderTodayScreen, {
        theme,
        locale,
        waveLabel: "",
        cutOff: "",
        coldChainCount: 0,
        liveRoutes: 0,
        totalParcels: 0,
        scannedParcels: 0,
        driversWaiting: 0,
        quickActions: SERVER_ROWS,
        drivers: [],
      }),
    );

    const texts = leafTexts();
    for (const row of SERVER_ROWS) {
      expect(texts).not.toContain(row.label);
      expect(texts).not.toContain(row.sub);
    }
    for (const label of [
      AR_STRINGS.loaderToday.scanOut,
      AR_STRINGS.loaderToday.quickActionTiles.manifest,
      AR_STRINGS.loaderToday.quickActionTiles.bayBoard,
      AR_STRINGS.loaderToday.quickActionTiles.inboundDock,
      AR_STRINGS.shell.screenTitles.hold,
      AR_STRINGS.taskViews.typeSync,
    ]) {
      expect(texts).toContain(label);
    }
    expect(latinWords()).toEqual([]);
  });
});

describe("inbound dock stage chip comes from the catalog by stage key (#2127 finding 2)", () => {
  const truck = (id: string, stage: MobileV2InboundTruck["stage"], stageLabel: string): MobileV2InboundTruck => ({
    id,
    leg: "شمال الرياض ← وسط جدة",
    vehicle: "8821",
    driver: "طارق الرشيدي",
    totalParcels: 2,
    sealNo: "44102",
    stage,
    stageLabel,
    etaMin: 30,
    plannedArrive: "",
  });

  test.each(ARABIC_LOCALES)("%s shows the Arabic stage for rows carrying English stage text", (locale) => {
    renderIn(
      locale,
      React.createElement(MobileV2InboundDockScreen, {
        theme,
        locale,
        dockLabel: "رصيف الاستلام",
        trucks: [truck("9912", "in-transit", "In transit"), truck("9914", "arrived", "Arrived"), truck("9916", "gate-out", "Gate-out")],
      }),
    );

    const texts = leafTexts();
    for (const english of ["In transit", "Arrived", "Gate-out"]) expect(texts).not.toContain(english);
    expect(texts).toContain(AR_STRINGS.route.stopStatuses.enroute);
    expect(texts).toContain(AR_STRINGS.trips.stage.arrived);
    expect(texts).toContain(AR_STRINGS.inboundDockScreen.unloading);
  });
});

describe("clock times follow the locale's numbering system (#2127 finding 5)", () => {
  test.each([
    ["ar-SA", true],
    ["ar", true],
    ["ar-AE", false],
    ["en-SA", false],
  ] as const)("%s formats the loader cut-off and the planned arrival", (locale, arabicDigits) => {
    renderIn(
      locale,
      React.createElement(
        React.Fragment,
        null,
        React.createElement(MobileV2LoaderTodayScreen, {
          theme,
          locale,
          waveLabel: "",
          cutOff: "07:30",
          coldChainCount: 0,
          liveRoutes: 0,
          totalParcels: 0,
          scannedParcels: 0,
          driversWaiting: 0,
          quickActions: [],
          drivers: [],
        }),
        React.createElement(MobileV2InboundDockScreen, {
          theme,
          locale,
          dockLabel: "",
          trucks: [
            {
              id: "9912",
              leg: "",
              vehicle: "8821",
              driver: "",
              totalParcels: 1,
              sealNo: null,
              stage: "in-transit",
              stageLabel: "",
              etaMin: 0,
              plannedArrive: "04:30",
            },
          ],
        }),
      ),
    );

    const texts = leafTexts();
    const joined = texts.join(" ");
    const cutOff = clock(locale, 7, 30);
    const planned = clock(locale, 4, 30);
    expect(texts).not.toContain("07:30");
    expect(joined).not.toContain("04:30");
    expect(texts).toContain(cutOff);
    expect(joined).toContain(planned);
    expect(cutOff).toMatch(arabicDigits ? /٧:٣٠/ : /7:30/);
    expect(planned).toMatch(arabicDigits ? /٤:٣٠/ : /4:30/);
  });
});

describe("catalog keys added for these screens are single-source (#2127 finding 3)", () => {
  const flatten = (value: unknown, prefix = ""): Array<[string, string]> =>
    Object.entries((value ?? {}) as Record<string, unknown>).flatMap(([key, child]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      if (typeof child === "string") return [[path, child] as [string, string]];
      return child && typeof child === "object" ? flatten(child, path) : [];
    });
  // loaderToday held only these three keys before this change.
  const TRUNK_LOADER_KEYS = new Set([
    "loaderToday.quickActionsErrorTitle",
    "loaderToday.quickActionsErrorMessage",
    "loaderToday.retry",
  ]);
  const ADDED_SECTIONS = [
    "loaderManifestScreen.",
    "bayBoardScreen.",
    "bayDetailScreen.",
    "inboundDockScreen.",
    "manifestDetailScreen.",
    "warehouseStatus.",
  ];
  const isAdded = (path: string) =>
    ADDED_SECTIONS.some((prefix) => path.startsWith(prefix)) ||
    (path.startsWith("loaderToday.") && !TRUNK_LOADER_KEYS.has(path));
  const normalize = (text: string) => text.replace(/\{\w+\}/g, "{}").trim().toLowerCase();
  const pluralFamily = (path: string) => path.replace(/(Zero|One|Two|Few|Many|Other)$/, "");

  test("no added English value repeats another catalog value", () => {
    const leaves = flatten(EN_STRINGS);
    const duplicates = leaves
      .filter(([path]) => isAdded(path))
      .map(([path, value]) => ({
        path,
        duplicates: leaves
          .filter(([other, otherValue]) => other !== path && normalize(otherValue) === normalize(value))
          .map(([other]) => other)
          .filter((other) => pluralFamily(other) !== pluralFamily(path)),
      }))
      .filter((entry) => entry.duplicates.length > 0);
    expect(duplicates).toEqual([]);
  });

  test("no added value hard-codes the kg unit (routeStopDetail.kg owns it)", () => {
    for (const catalog of [EN_STRINGS, AR_STRINGS]) {
      const withUnit = flatten(catalog).filter(([path, value]) => isAdded(path) && /\bkg\b|كغ/.test(value));
      expect(withUnit).toEqual([]);
    }
  });
});

describe("the screens use the shared FieldOps format helpers (#2127 finding 4)", () => {
  test.each(SCREENS)("%s keeps no copy of the ETA or parcel-count formatter", (file) => {
    const source = readFileSync(join(APP_SRC, file), "utf8");
    expect(source).not.toMatch(/parcelCount(?:Zero|One|Two|Few|Many|Other)/);
    expect(source).not.toMatch(/function formatEta\b|etaDuration|etaMinutes|etaLate/);
  });

  test("one shared parcel-count helper sits beside the FieldOps format helpers", () => {
    const helpers = readFileSync(join(APP_SRC, "mobile-v2-ops-helpers.ts"), "utf8");
    expect(helpers).toMatch(/export function formatMobileV2ParcelCount\(/);
    expect(helpers).toMatch(/export function formatMobileV2Eta\(/);
  });
});

describe("every caller passes the display locale (#2127 finding 7)", () => {
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  const ELEMENT =
    /<(MobileV2(?:LoaderToday|LoaderManifest|BayBoard|InboundDock|BayDetail|ManifestDetail)Screen)\b([\s\S]*?)\/>/g;

  test("each rendered screen element sets locale", () => {
    const elements = sourceFiles(APP_SRC).flatMap((file) =>
      Array.from(readFileSync(file, "utf8").matchAll(ELEMENT)).map((match) => ({
        at: `${relative(APP_SRC, file)} <${match[1]}>`,
        setsLocale: /\blocale=\{/.test(match[2] ?? ""),
      })),
    );
    // The gallery renders all six; the native shell renders the loader home and the hub renders the other five.
    expect(elements).toHaveLength(12);
    expect(elements.filter((element) => !element.setsLocale)).toEqual([]);
  });

  test("the loader home requires locale", () => {
    const source = readFileSync(join(APP_SRC, "mobile-v2-loader-today-screen.tsx"), "utf8");
    const props = /export interface MobileV2LoaderTodayScreenProps \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
    expect(props).toMatch(/readonly locale: string;/);
  });
});

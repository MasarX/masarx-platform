/** @jest-environment jsdom */
// #2321: `resolve_fieldops_tasks_v2` adds the recipient's name, the stop's district and street and
// the planned window end to each driver stop row. The Tasks row now titles a stop by the customer
// name, else a read title that is not a reference, else district and street, else area, else the
// task kind; its second line leads with the planned window as one range value in the organization
// zone, then the stop number and place, and drops parts the row already shows. The tracking code
// shows once. On main the row ignores the v2 fields and shows no time.
// Rows are raw `resolve_fieldops_tasks_v2` driver rows run through the app's own parser.
import * as React from "react";
import { render, within } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { STATIC_NUMERAL_SYSTEM, resolveNumberingSystem } from "../../../apps/fieldops/src/numeral-system-policy";
import {
  deriveMobileV2TaskRowText,
  formatMobileV2TaskWindow,
  joinMobileV2TaskSecondLine,
  parseMobileV2Task,
  type MobileV2Task,
} from "../../../apps/fieldops/src/mobile-v2-tasks-types";

// The screen must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

const FSI = String.fromCharCode(0x2068);
const PDI = String.fromCharCode(0x2069);
const ARABIC_INDIC_DIGIT = /[٠-٩]/;

// Synthetic identifiers in the read's shapes: a stop UUID, a `CS-` tracking number and a client reference.
const STOP_ID = "00000000-0000-4000-8000-000000002322";
const TRACKING = `CS-${STOP_ID}`;
const CLIENT_REF = "SYN-ORDER-2322";
const WINDOW_START = "2026-12-10T09:00:00+00:00";
const WINDOW_END = "2026-12-10T11:00:00+00:00";

const LOCALES = ["en", "ar-SA", "ar-AE"] as const;
type Locale = (typeof LOCALES)[number];

const COPY = { en: EN_STRINGS, "ar-SA": AR_STRINGS, "ar-AE": AR_STRINGS } as const;

// Synthetic place and name values per catalog language.
const PLACE = {
  en: { name: "Synthetic Recipient", district: "Olaya", street: "Synthetic Street 12", area: "North Zone" },
  ar: { name: "مستلم تجريبي", district: "العليا", street: "شارع تجريبي", area: "المنطقة الشمالية" },
} as const;

function placeFor(locale: Locale) {
  return locale === "en" ? PLACE.en : PLACE.ar;
}

// The stop number as the catalog writes it, with the display locale's digits, isolated in Arabic.
const EXPRESS = { en: "Express", "ar-SA": "سريع", "ar-AE": "سريع" } as const;
const STOP_TWO: Readonly<Record<Locale, string>> = {
  en: "Stop 2",
  "ar-SA": `المحطة ${FSI}٢${PDI}`,
  "ar-AE": `المحطة ${FSI}2${PDI}`,
};

type RawRow = Record<string, unknown>;

/** One driver `stop:` row as the v2 read returns it: v1 columns plus the v2 meta fields. */
function v2Row(overrides: { readonly row?: RawRow; readonly meta?: RawRow } = {}): RawRow {
  return {
    task_id: `stop:${STOP_ID}`,
    type: "delivery",
    title: TRACKING,
    sub: "express",
    urgency: "today",
    cta: "Open",
    route: `/mobile/stop/${STOP_ID}`,
    eta_iso: WINDOW_START,
    priority: 50,
    area: null,
    code: TRACKING,
    action: "delivery",
    tone: "neutral",
    ...overrides.row,
    meta: {
      route_run_id: "00000000-0000-4000-8000-000000000001",
      route_run_status: "in_progress",
      route_stop_status: "pending",
      shipment_id: "00000000-0000-4000-8000-000000000002",
      client_id: "00000000-0000-4000-8000-000000000003",
      service_level: "express",
      box_count: 2,
      shipment_status: "out_for_delivery",
      client_reference_number: CLIENT_REF,
      tracking_number: TRACKING,
      display_reference: TRACKING,
      window_end_at: WINDOW_END,
      ...overrides.meta,
    },
  };
}

function parse(row: RawRow): MobileV2Task {
  const task = parseMobileV2Task(row);
  if (task === null) throw new Error("fixture row must parse");
  return task;
}

/** An independent clock with the FieldOps time options, to compare the helper against. */
function referenceClock(locale: Locale, timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale === "en" ? "en" : "ar", {
    timeZone,
    calendar: "gregory",
    hourCycle: "h12",
    hour: "numeric",
    minute: "2-digit",
    numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
  });
}

function isolated(text: string, locale: Locale): string {
  return locale === "en" ? text : `${FSI}${text}${PDI}`;
}

/** Intl separates times with narrow and thin spaces; compare hand-written text with plain spaces. */
function plainSpaces(text: string | null): string | null {
  return text === null ? null : text.replace(/\s/g, " ");
}

describe("deriveMobileV2TaskRowText title fallback with v2 details (#2321)", () => {
  test.each(LOCALES)("%s: the customer name comes first and the place moves to the second line", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ row: { area: place.area }, meta: { customer_name: place.name, district: place.district, street: place.street } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(place.name);
    expect(text.code).toBe(TRACKING);
    expect(text.sub).toBe(`${place.district} · ${place.street} · ${EXPRESS[locale]}`);
  });

  test.each(LOCALES)("%s: a read title that is not a reference comes before the place", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ row: { title: "Synthetic dock run" }, meta: { district: place.district, street: place.street } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe("Synthetic dock run");
    expect(text.code).toBe(TRACKING);
  });

  test.each(LOCALES)("%s: a stop titled by its reference reads as its district and street", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ row: { area: place.area }, meta: { district: place.district, street: place.street } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(`${place.district} · ${place.street}`);
    expect(text.code).toBe(TRACKING);
  });

  test.each(LOCALES)("%s: a district equal to the street shows once", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ meta: { district: place.district, street: ` ${place.district.toUpperCase()} ` } });
    expect(deriveMobileV2TaskRowText(parse(row), locale).title).toBe(place.district);
  });

  test.each(LOCALES)("%s: the street alone titles a stop without a district", (locale) => {
    const place = placeFor(locale);
    expect(deriveMobileV2TaskRowText(parse(v2Row({ meta: { street: place.street } })), locale).title).toBe(place.street);
  });

  test.each(LOCALES)("%s: the area titles a stop without district or street", (locale) => {
    const place = placeFor(locale);
    expect(deriveMobileV2TaskRowText(parse(v2Row({ row: { area: place.area } })), locale).title).toBe(place.area);
  });

  test.each(LOCALES)("%s: a stop with no name or place reads as its task kind", (locale) => {
    expect(deriveMobileV2TaskRowText(parse(v2Row()), locale).title).toBe(COPY[locale].route.stopKinds.delivery);
    const pickup = v2Row({ row: { type: "pickup", title: CLIENT_REF }, meta: { display_reference: CLIENT_REF } });
    expect(deriveMobileV2TaskRowText(parse(pickup), locale).title).toBe(COPY[locale].route.stopKinds.pickup);
  });
});

describe("formatMobileV2TaskWindow (#2321)", () => {
  test.each([
    ["en", "UTC", "9:00 – 11:00 AM"],
    ["en", "Asia/Riyadh", "12:00 – 2:00 PM"],
    ["ar-AE", "Asia/Riyadh", `${FSI}12:00–2:00 م${PDI}`],
    ["ar-SA", "Asia/Riyadh", `${FSI}١٢:٠٠–٢:٠٠ م${PDI}`],
  ] as const)("%s in %s: the window is one range value in the organization zone", (locale, timeZone, expected) => {
    const window = formatMobileV2TaskWindow(parse(v2Row()), locale, timeZone);
    expect(window).toBe(isolated(referenceClock(locale, timeZone).formatRange(new Date(WINDOW_START), new Date(WINDOW_END)), locale));
    expect(plainSpaces(window)).toBe(expected);
  });

  test.each(LOCALES)("%s: digits follow the numeral policy and Arabic isolates the window", (locale) => {
    const window = formatMobileV2TaskWindow(parse(v2Row()), locale, "Asia/Riyadh") ?? "";
    expect(ARABIC_INDIC_DIGIT.test(window)).toBe(resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale) === "arab");
    expect(window.startsWith(FSI) && window.endsWith(PDI)).toBe(locale !== "en");
  });

  test.each(LOCALES)("%s: a window without a later end shows its start alone", (locale) => {
    const start = isolated(referenceClock(locale, "Asia/Riyadh").format(new Date(WINDOW_START)), locale);
    for (const end of [undefined, WINDOW_START, "2026-12-10T08:00:00+00:00", "not a time"]) {
      expect(formatMobileV2TaskWindow(parse(v2Row({ meta: { window_end_at: end } })), locale, "Asia/Riyadh")).toBe(start);
    }
  });

  test.each(LOCALES)("%s: no start, an unreadable start or an unknown zone shows no window", (locale) => {
    expect(formatMobileV2TaskWindow(parse(v2Row({ row: { eta_iso: null } })), locale, "Asia/Riyadh")).toBeNull();
    expect(formatMobileV2TaskWindow(parse(v2Row({ row: { eta_iso: "not a time" } })), locale, "Asia/Riyadh")).toBeNull();
    expect(formatMobileV2TaskWindow(parse(v2Row()), locale, "Not/A_Zone")).toBeNull();
  });

  test("an omitted zone reads as UTC", () => {
    expect(plainSpaces(formatMobileV2TaskWindow(parse(v2Row()), "en"))).toBe("9:00 – 11:00 AM");
    expect(deriveMobileV2TaskRowText(parse(v2Row()), "en").window).toBe(formatMobileV2TaskWindow(parse(v2Row()), "en", "UTC"));
  });
});

describe("Row text never repeats itself (#2321)", () => {
  test.each(LOCALES)("%s: no code under a customer name that reads the same, in any letter case", (locale) => {
    const text = deriveMobileV2TaskRowText(parse(v2Row({ meta: { customer_name: TRACKING.toLowerCase() } })), locale);
    expect(text.title).toBe(TRACKING.toLowerCase());
    expect(text.code).toBeNull();
  });

  test.each(LOCALES)("%s: the second line drops the read's area when the title or place already shows it", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ row: { area: place.district, sub: `express · ${place.district}` }, meta: { district: place.district, street: place.street } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(`${place.district} · ${place.street}`);
    expect(text.sub).toBe(EXPRESS[locale]);
  });

  test.each(LOCALES)("%s: a second line that only repeats the title is dropped", (locale) => {
    const place = placeFor(locale);
    const text = deriveMobileV2TaskRowText(parse(v2Row({ row: { sub: place.name }, meta: { customer_name: place.name } })), locale);
    expect(text.sub).toBeNull();
  });

  test.each(LOCALES)("%s: the second line leads with the window, then the stop number and place", (locale) => {
    const place = placeFor(locale);
    const row = v2Row({ meta: { sequence_order: 2, customer_name: place.name, district: place.district, street: place.street } });
    const text = deriveMobileV2TaskRowText(parse(row), locale, "Asia/Riyadh");
    expect(joinMobileV2TaskSecondLine(text)).toBe(
      `${text.window} · ${STOP_TWO[locale]} · ${place.district} · ${place.street} · ${EXPRESS[locale]}`,
    );
    expect(joinMobileV2TaskSecondLine({ ...text, window: null, sub: null })).toBeNull();
  });
});

// The rendered row: React Native is replaced by host components that render their props
// as data attributes, as in mobile-v2-task-row-text.test.ts.
type HostProps = { readonly children?: unknown; readonly testID?: string; readonly accessibilityLabel?: string };

function host(name: string) {
  return function NativeHost({ children, testID, accessibilityLabel }: HostProps): React.ReactElement {
    const content = typeof children === "function" ? (children as (state: { pressed: boolean }) => unknown)({ pressed: false }) : children;
    return React.createElement(
      "div",
      { "data-host": name, "data-testid": testID, "aria-label": accessibilityLabel },
      content as React.ReactNode,
    );
  };
}

const PHONE = { width: 390, height: 844, scale: 1, fontScale: 1 };

const mockNative = () => ({
  Dimensions: { get: () => PHONE },
  Pressable: host("Pressable"),
  ScrollView: host("ScrollView"),
  StyleSheet: { create: (styles: object) => styles, flatten: (style: unknown) => style, hairlineWidth: 1 },
  Text: host("Text"),
  TextInput: host("TextInput"),
  View: host("View"),
  useWindowDimensions: () => PHONE,
});

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-fx-map", () => ({ MobileV2FxMap: () => null }));
});

describe("Mobile V2 Tasks row shows a human title, the window and the code once (#2321)", () => {
  test.each(LOCALES)("%s: the rendered row", (locale) => {
    const { MobileV2TasksScreen } =
      require("../../../apps/fieldops/src/mobile-v2-tasks-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-tasks-screen");
    const place = placeFor(locale);
    const task = parse(v2Row({ meta: { sequence_order: 2, customer_name: place.name, district: place.district, street: place.street } }));
    const { container } = render(React.createElement(MobileV2TasksScreen, {
      theme: MOBILE_V2_THEMES.hivis,
      locale,
      timeZone: "Asia/Riyadh",
      state: { kind: "ready", tasks: [task] },
      query: "",
      onQueryChange: () => undefined,
      onTaskPress: () => undefined,
    }));
    const window = isolated(referenceClock(locale, "Asia/Riyadh").formatRange(new Date(WINDOW_START), new Date(WINDOW_END)), locale);
    const [row] = within(container).getAllByTestId("mobile-v2-task-row");
    expect(within(row!).getByTestId("mobile-v2-task-title").textContent).toBe(place.name);
    expect(within(row!).getByTestId("mobile-v2-task-tracking-code").textContent).toBe(TRACKING);
    expect(within(row!).getByTestId("mobile-v2-task-sub").textContent).toBe(
      `${window} · ${STOP_TWO[locale]} · ${place.district} · ${place.street} · ${EXPRESS[locale]}`,
    );
    expect(row!.textContent?.split(TRACKING)).toHaveLength(2);
    expect(row!.getAttribute("aria-label")).toContain(window);
    if (resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale) === "latn") {
      expect(row!.textContent).not.toMatch(ARABIC_INDIC_DIGIT);
    }
  });
});

/** @jest-environment jsdom */
// #2321: the driver task list read titles each stop with its shipment reference, and the
// Tasks row showed that reference twice: as the title and as the tracking code under it.
// The row title is now the customer name, else the read's title when it is not one of the
// task's references, else the stop's area, else the task kind from the catalog; the code
// shows once and never under a title that reads the same. The stop number leads the second
// line with the display locale's digits. On main the helper does not exist and the row
// renders the reference as both title and code.
// Rows are raw `resolve_fieldops_tasks_v1` driver rows run through the app's own parser.
import * as React from "react";
import { render, within } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { STATIC_NUMERAL_SYSTEM, resolveNumberingSystem } from "../../../apps/fieldops/src/numeral-system-policy";
import {
  deriveMobileV2TaskRowText,
  parseMobileV2Task,
  type MobileV2Task,
} from "../../../apps/fieldops/src/mobile-v2-tasks-types";

// The screen must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

const FSI = String.fromCharCode(0x2068);
const PDI = String.fromCharCode(0x2069);

// Synthetic identifiers in the read's shapes: a stop UUID, a `CS-` tracking number and a client reference.
const STOP_ID = "00000000-0000-4000-8000-000000002321";
const TRACKING = `CS-${STOP_ID}`;
const CLIENT_REF = "SYN-ORDER-2321";

type RawRow = Record<string, unknown>;

/** One driver `stop:` row as the read returns it (title, code and meta as the SQL projects them). */
function stopRow(overrides: { readonly row?: RawRow; readonly meta?: RawRow } = {}): RawRow {
  return {
    task_id: `stop:${STOP_ID}`,
    type: "delivery",
    title: TRACKING,
    sub: "express",
    urgency: "today",
    cta: "Open",
    route: `/mobile/stop/${STOP_ID}`,
    eta_iso: "2026-12-10T09:00:00+00:00",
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
      ...overrides.meta,
    },
  };
}

function parse(row: RawRow): MobileV2Task {
  const task = parseMobileV2Task(row);
  if (task === null) throw new Error("fixture row must parse");
  return task;
}

const COPY = { en: EN_STRINGS, ar: AR_STRINGS } as const;

describe("deriveMobileV2TaskRowText title fallback (#2321)", () => {
  test.each(["en", "ar"] as const)("%s: a stop titled by its reference reads as its task kind and shows the code once", (locale) => {
    const text = deriveMobileV2TaskRowText(parse(stopRow()), locale);
    expect(text.title).toBe(COPY[locale].route.stopKinds.delivery);
    expect(text.code).toBe(TRACKING);
  });

  test.each(["en", "ar"] as const)("%s: a pickup titled by its client reference reads as Pickup", (locale) => {
    const row = stopRow({ row: { type: "pickup", title: CLIENT_REF }, meta: { display_reference: CLIENT_REF } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(COPY[locale].route.stopKinds.pickup);
    expect(text.code).toBe(TRACKING);
  });

  test.each([
    ["en", "Olaya"],
    ["ar", "العليا"],
  ] as const)("%s: the stop's area comes before the task kind", (locale, area) => {
    const row = stopRow({ row: { area, sub: `express · ${area}` } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(area);
    expect(text.code).toBe(TRACKING);
  });

  test.each([
    ["en", "Synthetic Customer"],
    ["ar", "عميل تجريبي"],
  ] as const)("%s: a customer name comes before the area", (locale, name) => {
    const row = stopRow({ row: { area: "Olaya" }, meta: { customer_name: name } });
    expect(deriveMobileV2TaskRowText(parse(row), locale).title).toBe(name);
  });

  test("a read title that is not a reference stays, with its code", () => {
    const row = {
      task_id: "run:00000000-0000-4000-8000-000000000004",
      type: "route_review",
      title: "Run 00000000",
      sub: "pending_review",
      urgency: "today",
      cta: "Review",
      route: "/mobile/supervisor-today?run=00000000-0000-4000-8000-000000000004",
      eta_iso: null,
      priority: 50,
      area: "Olaya",
      code: "RUN-000000",
      action: "review",
      tone: "neutral",
      meta: { route_run_id: "00000000-0000-4000-8000-000000000004", route_run_status: "pending_review" },
    };
    const text = deriveMobileV2TaskRowText(parse(row), "en");
    expect(text.title).toBe("Run 00000000");
    expect(text.code).toBe("RUN-000000");
  });
});

describe("deriveMobileV2TaskRowText never repeats the code (#2321)", () => {
  test.each(["en", "ar"] as const)("%s: no code under a title that reads the same, in any letter case", (locale) => {
    const row = stopRow({ meta: { customer_name: TRACKING.toLowerCase() } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe(TRACKING.toLowerCase());
    expect(text.code).toBeNull();
  });

  test.each(["en", "ar"] as const)("%s: no second line that repeats the area title", (locale) => {
    const row = stopRow({ row: { area: "Olaya", sub: "Olaya" } });
    const text = deriveMobileV2TaskRowText(parse(row), locale);
    expect(text.title).toBe("Olaya");
    expect(text.sub).toBeNull();
  });
});

describe("deriveMobileV2TaskRowText stop number and numeral policy (#2321)", () => {
  test.each([
    ["en", "latn", "Stop 3 · express"],
    ["ar-AE", "latn", `المحطة ${FSI}3${PDI} · express`],
    ["ar-SA", "arab", `المحطة ${FSI}٣${PDI} · express`],
    ["ar", "arab", `المحطة ${FSI}٣${PDI} · express`],
  ] as const)("%s: the stop number leads the second line in %s digits", (locale, system, sub) => {
    expect(resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale)).toBe(system);
    const text = deriveMobileV2TaskRowText(parse(stopRow({ meta: { sequence_order: 3 } })), locale);
    expect(text.sub).toBe(sub);
  });

  test("a row without a stop number keeps the read's second line", () => {
    expect(deriveMobileV2TaskRowText(parse(stopRow()), "en").sub).toBe("express");
  });
});

// The rendered row: React Native is replaced by host components that render their props
// as data attributes, as in mobile-v2-tasks-row-layout.test.ts.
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

describe("Mobile V2 Tasks row shows the reference once (#2321)", () => {
  test.each(["en", "ar"] as const)("%s: the row titles the stop by kind and shows the tracking code once", (locale) => {
    const { MobileV2TasksScreen } =
      require("../../../apps/fieldops/src/mobile-v2-tasks-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-tasks-screen");
    const { container } = render(React.createElement(MobileV2TasksScreen, {
      theme: MOBILE_V2_THEMES.hivis,
      locale,
      state: { kind: "ready", tasks: [parse(stopRow({ meta: { sequence_order: 1 } }))] },
      query: "",
      onQueryChange: () => undefined,
      onTaskPress: () => undefined,
    }));
    const [row] = within(container).getAllByTestId("mobile-v2-task-row");
    expect(within(row!).getByTestId("mobile-v2-task-title").textContent).toBe(COPY[locale].route.stopKinds.delivery);
    expect(within(row!).getByTestId("mobile-v2-task-tracking-code").textContent).toBe(TRACKING);
    expect(row!.textContent?.split(TRACKING)).toHaveLength(2);
    expect(row!.getAttribute("aria-label")).toContain(TRACKING);
  });
});

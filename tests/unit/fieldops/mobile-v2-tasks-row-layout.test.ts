/** @jest-environment jsdom */
// #1106: at phone width the Tasks row gave the monospace tracking code its natural width
// beside a one-line title, which left room for one title character. Each row now stacks a
// title of up to two lines above the whole tracking code, in English and Arabic.
// React Native is replaced by host components that render their props as data attributes,
// so the checks read rendered props and nesting.
import * as React from "react";
import { fireEvent, render, within } from "@testing-library/react";

import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

// The screen must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

type Style = Record<string, unknown>;
type HostProps = {
  readonly children?: unknown;
  readonly style?: unknown;
  readonly testID?: string;
  readonly numberOfLines?: number;
  readonly onPress?: () => void;
};

let rowRenders = 0;

const PHONE = { width: 390, height: 844, scale: 1, fontScale: 1 };

function flattenStyle(style: unknown): Style {
  if (typeof style === "function") return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style !== null && typeof style === "object" ? { ...(style as Style) } : {};
}

function host(name: string) {
  return function NativeHost({ children, style, testID, numberOfLines, onPress }: HostProps): React.ReactElement {
    if (testID === "mobile-v2-task-row") rowRenders += 1;
    const content = typeof children === "function" ? (children as (state: { pressed: boolean }) => unknown)({ pressed: false }) : children;
    return React.createElement(
      "div",
      { onClick: onPress, "data-host": name, "data-testid": testID, "data-lines": numberOfLines, "data-style": JSON.stringify(flattenStyle(style)) },
      content as React.ReactNode,
    );
  };
}

const mockNative = () => ({
  Dimensions: { get: () => PHONE },
  Pressable: host("Pressable"),
  ScrollView: host("ScrollView"),
  StyleSheet: { create: (styles: object) => styles, flatten: flattenStyle, hairlineWidth: 1 },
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

function task(id: string, title: string, code: string): MobileV2Task {
  return {
    task_id: id,
    type: "delivery",
    title,
    sub: null,
    urgency: "today",
    cta: "Open",
    route: "/mobile/tasks",
    eta_iso: null,
    priority: 0,
    area: null,
    code,
    action: "open",
    tone: "neutral",
    meta: {},
  };
}

// Synthetic titles long enough to wrap on a phone, and codes that must show whole.
const TASKS: Readonly<Record<"en" | "ar", ReadonlyArray<MobileV2Task>>> = {
  en: [
    task("task-1", "Deliver two boxes to the north warehouse loading bay", "MX-20261130-000123"),
    task("task-2", "Collect a return from the city centre branch counter", "MX-20261130-000456"),
  ],
  ar: [
    task("task-1", "تسليم صندوقين إلى رصيف التحميل في المستودع الشمالي", "MX-20261130-000123"),
    task("task-2", "استلام شحنة مرتجعة من فرع وسط المدينة", "MX-20261130-000456"),
  ],
};

type Locale = keyof typeof TASKS;

function renderRows(locale: Locale): HTMLElement[] {
  const { MobileV2TasksScreen } =
    require("../../../apps/fieldops/src/mobile-v2-tasks-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-tasks-screen");
  const { container } = render(React.createElement(MobileV2TasksScreen, {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    state: { kind: "ready", tasks: TASKS[locale] },
    query: "",
    onQueryChange: () => undefined,
    onTaskPress: () => undefined,
  }));
  return within(container).getAllByTestId("mobile-v2-task-row");
}

function styleOf(element: Element | null): Style {
  return JSON.parse(element?.getAttribute("data-style") ?? "{}") as Style;
}

function parts(row: HTMLElement): { readonly title: HTMLElement; readonly code: HTMLElement } {
  return {
    title: within(row).getByTestId("mobile-v2-task-title"),
    code: within(row).getByTestId("mobile-v2-task-tracking-code"),
  };
}

describe("Mobile V2 Tasks row layout at a 390 px phone width", () => {
  test.each(["en", "ar"] as const)("%s: the title wraps to two lines above the whole tracking code", (locale) => {
    const rows = renderRows(locale);
    expect(rows).toHaveLength(TASKS[locale].length);
    for (const row of rows) {
      const { title, code } = parts(row);
      const expected = TASKS[locale].find((t) => t.title === title.textContent);
      expect(expected).toBeDefined();
      expect(title.getAttribute("data-lines")).toBe("2");
      // Whole code: no line limit and no growth.
      expect(code.textContent).toBe(expected?.code);
      expect(code.hasAttribute("data-lines")).toBe(false);
      expect(styleOf(code).flex ?? 0).toBe(0);
      expect(styleOf(code).flexGrow ?? 0).toBe(0);
      // Own line: the code follows the title in the same column, not in a row beside it.
      expect(code.parentElement).toBe(title.parentElement);
      expect(styleOf(title.parentElement).flexDirection ?? "column").toBe("column");
      expect(title.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  test("the ar row mirrors the en structure, keeps the code left to right, and uses logical properties", () => {
    const shape = (row: HTMLElement) =>
      Array.from(row.querySelectorAll("[data-host]")).map((el) => `${el.getAttribute("data-host")}:${el.getAttribute("data-testid") ?? ""}`);
    const en = renderRows("en");
    const ar = renderRows("ar");
    expect(ar.map(shape)).toEqual(en.map(shape));
    for (const row of ar) {
      const { title, code } = parts(row);
      expect(styleOf(code).writingDirection).toBe("ltr");
      for (const element of [title, code, title.parentElement]) {
        expect(Object.keys(styleOf(element)).filter((key) => /Left|Right|^left$|^right$/.test(key))).toEqual([]);
      }
    }
  });
});

test("a shell redraw leaves unchanged rows alone, and a row still calls the latest handler", () => {
  const { MobileV2TasksScreen } =
    require("../../../apps/fieldops/src/mobile-v2-tasks-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-tasks-screen");
  const state = { kind: "ready", tasks: TASKS.en } as const;
  const screen = (onTaskPress: (task: MobileV2Task) => void) => React.createElement(MobileV2TasksScreen, {
    theme: MOBILE_V2_THEMES.hivis, locale: "en", state, query: "", onQueryChange: () => undefined, onTaskPress,
  });
  const first = jest.fn();
  const latest = jest.fn();
  rowRenders = 0;
  const view = render(screen(first));
  expect(rowRenders).toBe(TASKS.en.length);
  view.rerender(screen(latest));
  expect(rowRenders).toBe(TASKS.en.length);
  fireEvent.click(within(view.container).getAllByTestId("mobile-v2-task-row")[0]);
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledWith(TASKS.en[0]);
});

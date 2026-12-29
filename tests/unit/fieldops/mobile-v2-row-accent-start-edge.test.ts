/** @jest-environment jsdom */
// #971: the route current stop, the urgent task row and the supervisor
// selected row mark their state with a 3px accent on the row's start edge:
// the right in Arabic and the left in English. Checked on the DOM that
// react-native-web renders under the V2 theme provider's root `dir`.
import * as React from "react";
import { render, within } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2SupervisorScreen } from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import { MobileV2TasksScreen } from "../../../apps/fieldops/src/mobile-v2-tasks-screen";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-v2-fx-map", () => ({ MobileV2FxMap: () => null }));

type Locale = "en-SA" | "ar-SA";

const theme = MOBILE_V2_THEMES.hivis;

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function inLocale(locale: Locale, child: React.ReactElement): HTMLElement {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  ).container;
}

function routeCurrentStop(locale: Locale): HTMLElement {
  const view = { id: "all", name: "All", emoji: "", builtin: true };
  const container = inLocale(
    locale,
    React.createElement(MobileV2RouteScreen, {
      theme,
      activeView: view,
      views: [view],
      rows: [
        {
          id: "stop-1",
          seq: 1,
          customer: "Customer 101",
          address: "Synthetic address 1",
          sla: "10:00",
          status: "current",
          cod: 0,
          fragile: false,
          attempts: 0,
        },
      ],
      totalStops: 1,
      searchValue: "",
      density: "comfy",
      sortLabel: "Sort",
      groupLabel: "Group",
      filterCount: 0,
      dirty: false,
      onSelectStop: () => undefined,
    }),
  );
  // The stretched-action button sits inside the stop row that owns the 3px start-edge accent.
  return within(container).getByRole("button", { name: "Stop 1, Customer 101" }).parentElement!;
}

function urgentTaskRow(locale: Locale): HTMLElement {
  const task: MobileV2Task = {
    task_id: "task-1",
    type: "delivery",
    title: "Synthetic urgent delivery",
    sub: null,
    urgency: "now",
    cta: "Open",
    route: "/mobile/tasks",
    eta_iso: null,
    priority: 0,
    area: null,
    code: "MX-20261130-000971",
    action: "open",
    tone: "danger",
    meta: {},
  };
  const container = inLocale(
    locale,
    React.createElement(MobileV2TasksScreen, {
      theme,
      state: { kind: "ready", tasks: [task] },
      query: "",
      onQueryChange: () => undefined,
      onTaskPress: () => undefined,
    }),
  );
  const [row] = within(container).getAllByTestId("mobile-v2-task-row");
  return row!;
}

function supervisorSelectedRow(locale: Locale): HTMLElement {
  const container = inLocale(
    locale,
    React.createElement(MobileV2SupervisorScreen, {
      theme,
      timeZone: null,
      supervisorName: "Supervisor 1",
      queue: [{ id: "item-1", kind: "incident", driver: "Driver 7", ref: "REF-971", atMs: Date.now(), detail: "Synthetic detail" }],
      activeId: "item-1",
      forceLayout: "split",
    }),
  );
  // The active queue button uses aria-current="true" and wraps the HkRow carrying the 3px start-edge accent.
  const button = within(container).getByRole("button", { current: true });
  return button.firstElementChild as HTMLElement;
}

const ROWS = [
  ["route current stop", routeCurrentStop],
  ["urgent task row", urgentTaskRow],
  ["supervisor selected row", supervisorSelectedRow],
] as const;

describe("FieldOps V2 row accents sit on the start edge (#971)", () => {
  test.each(ROWS)("ar-SA: the %s accent is on the right", (_name, rowIn) => {
    const style = rowIn("ar-SA").style;
    expect(style.borderRightWidth).toBe("3px");
    expect(style.borderRightColor).not.toBe("");
    expect(style.borderRightColor).not.toBe("transparent");
    expect(style.borderLeftWidth).not.toBe("3px");
  });

  test.each(ROWS)("en-SA: the %s accent is on the left", (_name, rowIn) => {
    const style = rowIn("en-SA").style;
    expect(style.borderLeftWidth).toBe("3px");
    expect(style.borderLeftColor).not.toBe("");
    expect(style.borderLeftColor).not.toBe("transparent");
    expect(style.borderRightWidth).not.toBe("3px");
  });
});

/** @jest-environment jsdom */
// #2177: FieldOps V2 icon-only controls render a tap box of at least 44x44
// (WCAG 2.2 SC 2.5.8, the FieldOps rule `mobile-a11y.touch-target-too-small`)
// with the glyph centred. hitSlop does not change the rendered box on web, so
// the box itself must be large enough. Design ruling (8 Dec): the box sits
// fully inside its bar or row and overlaps neither the title nor any other
// tappable element, and the title keeps its place.
// jsdom does no layout, so the geometry is checked on the style props the
// components pass to React Native (the same on web and native): for FxAppBar
// on the element tree it returns, and for rendered screens on the props of
// the component that drew each DOM button and its container.
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { MIN_TOUCH_TARGET_PX } from "../../../apps/fieldops/src/mobile-a11y-audit";
import { MobileV2BottomSheet } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet";
import { MobileV2MapScreen } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import type { MobileV2PodPolicy } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { FxIconButton, type FxIconButtonProps } from "../../../apps/fieldops/src/mobile-v2-primitives";
import { FxAppBar, type FxAppBarProps } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2StopScreen, type MobileV2StopDetail } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_DIMENSIONS, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => ({ CameraView: () => null, useCameraPermissions: () => [{ granted: true }, async () => ({ granted: true })] }),
);
// As in mobile-v2-icon-accessible-name.test.ts: the Svg root renders through
// react-native-web; the shapes inside are not needed here.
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
  SafeAreaProvider: ({ children }: { readonly children?: unknown }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

type Locale = "en-SA" | "ar-SA";
type Style = Readonly<Record<string, unknown>>;
type AnyElement = React.ReactElement<Readonly<Record<string, unknown>>>;

const LOCALES: ReadonlyArray<readonly [Locale, FieldOpsStrings]> = [
  ["en-SA", EN_STRINGS],
  ["ar-SA", AR_STRINGS],
];
// The app bar draws its lead glyphs at 22px; before #2177 that was the lead's slot.
const LEAD_GLYPH_PX = 22;
// The POD step header's Back was a 36px box with an 8px start overhang: a 28px
// slot whose glyph centre sat 10px from the slot start.
const POD_BACK_SLOT_PX = 28;
const POD_BACK_GLYPH_CENTRE_PX = 10;
// The Stop detail call and WhatsApp tiles are 38px; the map controls are 40px tiles.
const STOP_TILE_PX = 38;
const MAP_TILE_PX = 40;

const theme = MOBILE_V2_THEMES.hivis;
const podPolicy: MobileV2PodPolicy = { version: 1, methods: ["photo"], failReasons: [], codCurrency: "SAR" };
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function withTheme(locale: Locale, child: React.ReactElement): React.ReactElement {
  return React.createElement(MobileV2ThemeProvider, {
    storage,
    initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
    children: child,
  });
}

/** The app bar's own element tree, as FxAppBar returns it under the locale's theme context. */
function appBarTree(locale: Locale, props: FxAppBarProps): AnyElement {
  const captured: { tree?: AnyElement } = {};
  function Capture(): null {
    captured.tree = FxAppBar(props) as AnyElement;
    return null;
  }
  render(withTheme(locale, React.createElement(Capture)));
  if (captured.tree === undefined) throw new Error("Expected the app bar tree");
  return captured.tree;
}

function childElements(element: AnyElement): AnyElement[] {
  return React.Children.toArray(element.props.children as React.ReactNode).filter(
    (child): child is AnyElement => React.isValidElement(child),
  );
}

function flatStyle(style: unknown): Style {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatStyle)) as Style;
  return style !== null && typeof style === "object" ? (style as Style) : {};
}

/** Style of the Pressable an FxIconButton element renders. */
function iconButtonStyle(element: AnyElement): Style {
  return flatStyle((FxIconButton(element.props as unknown as FxIconButtonProps) as AnyElement).props.style);
}

type Fiber = {
  readonly type: unknown;
  readonly memoizedProps?: Readonly<Record<string, unknown>> | null;
  readonly return: Fiber | null;
};

/** The style prop of the nearest React Native component that drew this DOM node. */
function nativeStyle(node: Element | null): Style {
  if (node === null) throw new Error("Expected a DOM node");
  const key = Object.keys(node).find((name) => name.startsWith("__reactFiber$"));
  if (key === undefined) throw new Error("Expected a React-rendered DOM node");
  for (let fiber: Fiber | null = (node as unknown as Record<string, Fiber>)[key]; fiber !== null; fiber = fiber.return) {
    if (typeof fiber.type === "string") continue;
    const style = fiber.memoizedProps?.style;
    if (style !== undefined && style !== null && typeof style !== "function") return flatStyle(style);
  }
  throw new Error("Expected a styled React Native component");
}

function num(style: Style, key: string): number {
  return typeof style[key] === "number" ? (style[key] as number) : Number.NaN;
}

type Geometry = {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  /** Growth (px) past the slot toward the start and the end. */
  readonly startGrowth: number;
  readonly endGrowth: number;
  /** Width the row lays out for the control. */
  readonly footprint: number;
  readonly centred: boolean;
  /** Margin keys that are physical or vertical; must be none. */
  readonly otherMargins: ReadonlyArray<string>;
};

function geometry(label: string, style: Style): Geometry {
  const width = typeof style.minWidth === "number" ? num(style, "minWidth") : num(style, "width");
  const height = typeof style.minHeight === "number" ? num(style, "minHeight") : num(style, "height");
  const marginStart = typeof style.marginStart === "number" ? style.marginStart : 0;
  const marginEnd = typeof style.marginEnd === "number" ? style.marginEnd : 0;
  return {
    label,
    width,
    height,
    startGrowth: -marginStart,
    endGrowth: -marginEnd,
    footprint: width + marginStart + marginEnd,
    centred: style.alignItems === "center" && style.justifyContent === "center",
    otherMargins: Object.keys(style).filter((name) => name.startsWith("margin") && name !== "marginStart" && name !== "marginEnd"),
  };
}

function expectTapBox(g: Geometry, slot: number): void {
  expect({ label: g.label, width: g.width >= MIN_TOUCH_TARGET_PX, height: g.height >= MIN_TOUCH_TARGET_PX })
    .toEqual({ label: g.label, width: true, height: true });
  expect({ label: g.label, centred: g.centred }).toEqual({ label: g.label, centred: true });
  // No vertical overhang (the row grows to the box) and only logical start/end margins (RTL mirrors them).
  expect({ label: g.label, otherMargins: g.otherMargins }).toEqual({ label: g.label, otherMargins: [] });
  // The row still lays out the old slot, so neighbours and the title keep their place.
  expect({ label: g.label, footprint: g.footprint }).toEqual({ label: g.label, footprint: slot });
}

function expectWithin(g: Geometry, startRoom: number, endRoom: number): void {
  expect({ label: g.label, startRoom, endRoom, start: g.startGrowth <= startRoom, end: g.endGrowth <= endRoom })
    .toEqual({ label: g.label, startRoom, endRoom, start: true, end: true });
}

function rendered(label: string): { readonly g: Geometry; readonly container: Style; readonly button: HTMLElement } {
  const button = screen.getByRole("button", { name: label });
  return { g: geometry(label, nativeStyle(button)), container: nativeStyle(button.parentElement), button };
}

describe("FieldOps icon-only tap targets (#2177)", () => {
  test("the rule's floor is 44 CSS px", () => {
    expect(MIN_TOUCH_TARGET_PX).toBe(44);
  });

  describe.each(LOCALES)("FxAppBar in %s", (locale, strings) => {
    test.each([
      ["Back", { onBack: () => undefined }, strings.shell.back],
      ["menu", { onMenu: () => undefined }, strings.shell.openMenu],
    ] as const)("%s is a 44x44 box inside the bar that does not overlap the title", (_name, handler, label) => {
      const bar = appBarTree(locale, { title: "Synthetic title", ...handler });
      const barStyle = flatStyle(bar.props.style);
      const [lead, title] = childElements(bar);
      expect(lead.type).toBe(FxIconButton);
      expect(lead.props.accessibilityLabel).toBe(label);
      // The title column follows the lead, and the bar centres its row vertically with no fixed height.
      expect(flatStyle(title.props.style).flex).toBe(1);
      expect(barStyle.alignItems).toBe("center");
      expect([barStyle.height, barStyle.maxHeight]).toEqual([undefined, undefined]);

      const g = geometry(label, iconButtonStyle(lead));
      expectTapBox(g, LEAD_GLYPH_PX);
      // Start growth stays in the bar's padding; end growth stays in the gap before the title.
      expectWithin(g, num(barStyle, "paddingHorizontal"), num(barStyle, "columnGap"));
    });

    test("the Saved Views title button is at least 44x44, has no hitSlop and starts after the menu box", () => {
      const label = strings.shell.changeView.replace("{title}", () => "Synthetic title");
      const bar = appBarTree(locale, {
        title: "Synthetic title",
        sub: "Synthetic subtitle",
        onMenu: () => undefined,
        onTitlePress: () => undefined,
      });
      const barStyle = flatStyle(bar.props.style);
      const [lead, column] = childElements(bar);
      const [titleButton] = childElements(column);
      expect(titleButton.props.accessibilityLabel).toBe(label);
      expect(titleButton.props.hitSlop).toBeUndefined();
      const style = flatStyle(titleButton.props.style);
      expect(num(style, "minHeight")).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
      expect(num(style, "minWidth")).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
      expect(Object.keys(style).filter((name) => name.startsWith("margin"))).toEqual([]);
      // The subtitle sits inside the button, so the button needs no extra bar height.
      expect(childElements(titleButton)).toHaveLength(2);
      // The menu box ends within the column gap, where the title button's box begins.
      const menu = geometry(strings.shell.openMenu, iconButtonStyle(lead));
      expectWithin(menu, num(barStyle, "paddingHorizontal"), num(barStyle, "columnGap"));
    });

    test("a right-rail icon action is a 44x44 box that overlaps neither the title nor the bar edge", () => {
      const bar = appBarTree(locale, {
        title: "Synthetic title",
        onMenu: () => undefined,
        right: React.createElement(FxIconButton, {
          icon: "map",
          iconSize: 20,
          slot: MOBILE_V2_DIMENSIONS.appBarActionSlot,
          color: theme.ink,
          accessibilityLabel: strings.actionAccessibility.openRouteMap,
          onPress: () => undefined,
        }),
      });
      const barStyle = flatStyle(bar.props.style);
      const rail = childElements(bar).at(-1);
      const action = rail === undefined ? undefined : childElements(rail)[0];
      if (action === undefined) throw new Error("Expected the right-rail action");
      expect(action.props.accessibilityLabel).toBe(strings.actionAccessibility.openRouteMap);

      const g = geometry(strings.actionAccessibility.openRouteMap, iconButtonStyle(action));
      expectTapBox(g, MOBILE_V2_DIMENSIONS.appBarActionSlot);
      expectWithin(g, num(barStyle, "columnGap"), num(barStyle, "paddingHorizontal"));
    });
  });

  test.each(LOCALES)("%s: the POD step Back keeps its slot and glyph and stays clear of the step title", (locale, strings) => {
    render(React.createElement(MobileV2PodScreen, {
      theme,
      locale,
      policy: podPolicy,
      failSheetOpen: false,
      onCloseFailSheet: () => undefined,
      onCommit: () => undefined,
      onExit: () => undefined,
      onSubmitFail: () => undefined,
    }));
    const { g, container } = rendered(strings.shell.back);
    expectTapBox(g, POD_BACK_SLOT_PX);
    expectWithin(g, num(container, "paddingHorizontal"), num(container, "columnGap"));
    // The glyph centre stays where the old 36px box at an 8px start overhang put it.
    expect(g.width / 2 - g.startGrowth).toBe(POD_BACK_GLYPH_CENTRE_PX);
  });

  test.each(LOCALES)("%s: the POD fail-sheet close is a full 44x44 box in its row", (locale, strings) => {
    render(React.createElement(MobileV2PodScreen, {
      theme,
      locale,
      policy: podPolicy,
      failSheetOpen: true,
      onCloseFailSheet: () => undefined,
      onCommit: () => undefined,
      onExit: () => undefined,
      onSubmitFail: () => undefined,
    }));
    const { g } = rendered(strings.pod.closeFailSheet);
    expectTapBox(g, MIN_TOUCH_TARGET_PX);
    expectWithin(g, 0, 0);
  });

  test.each(LOCALES)("%s: the Stop detail call, WhatsApp and parcel scan buttons are 44x44 boxes", (locale, strings) => {
    const stop: MobileV2StopDetail = {
      id: "50fa256f-58e9-4071-a8f8-54be6743210f",
      seq: 1,
      customerInitials: "PV",
      customerName: "Preview Recipient",
      customerPhone: "FIXTURE-PHONE",
      trackingCode: "FIXTURE-TRACKING",
      stopType: "delivery",
      hazards: [],
      etaMinutes: 0,
      distanceKm: 0,
      window: "10:00",
      addressLines: ["Preview address"],
      parcels: [{ id: "box-1", code: "TEST-BOX-01", status: "pending" }],
      proofChecklist: [],
      timeline: [],
    };
    render(React.createElement(MobileV2StopScreen, { theme, stop, locale, onPodSubmit: () => undefined, onScanParcel: () => undefined }));
    for (const label of [strings.detail.call, strings.stop.whatsapp]) {
      const { g, button } = rendered(label);
      expectTapBox(g, STOP_TILE_PX);
      // The tiles stack in a column (no vertical overhang, so their boxes never overlap)
      // after the customer details, separated by the card row's gap.
      const row = nativeStyle(button.parentElement?.parentElement ?? null);
      expectWithin(g, num(row, "gap"), num(row, "gap"));
    }
    const scan = screen.getByTestId("mobile-v2-stop-scan-parcel");
    expect(scan.getAttribute("aria-label")).toBe(strings.detail.scanParcel);
    const g = geometry(strings.detail.scanParcel, nativeStyle(scan));
    expectTapBox(g, MIN_TOUCH_TARGET_PX);
    expectWithin(g, 0, 0);
  });

  test.each(LOCALES)("%s: each map control's 40px tile sits in a 44x44 box inside the control rail", (locale, strings) => {
    render(React.createElement(MobileV2MapScreen, {
      theme,
      locale,
      routeId: "TEST-ROUTE",
      pendingCount: 0,
      distanceLeftKm: 0,
      alerts: [],
      upcoming: [],
      active: null,
      followEnabled: false,
      trafficEnabled: false,
    }));
    const a11y = strings.actionAccessibility;
    for (const label of [a11y.followLocation, a11y.toggleTraffic, a11y.reoptimizeRoute, a11y.saveCurrentLocation]) {
      const { g, container } = rendered(label);
      expectTapBox(g, MAP_TILE_PX);
      // The rail is inset from the screen edge; the box grows into that inset only.
      const inset = num(container, "right");
      expectWithin(g, inset, inset);
    }
  });

  test.each(LOCALES)("%s: the bottom sheet close grows within the header gap and padding", (locale, strings) => {
    render(withTheme(locale, React.createElement(MobileV2BottomSheet, {
      theme,
      visible: true,
      onClose: () => undefined,
      title: "Synthetic sheet",
      headerRight: React.createElement("span", null, "Synthetic action"),
      children: null,
    })));
    const { g, container } = rendered(strings.actionAccessibility.closeSheet);
    expectTapBox(g, MOBILE_V2_DIMENSIONS.sheetCloseTile);
    expectWithin(g, num(container, "columnGap"), num(container, "paddingHorizontal"));
  });
});

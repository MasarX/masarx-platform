/** @jest-environment jsdom */
// #2177: FieldOps V2 icon-only controls (the app bar Back, menu and right-rail
// actions, the POD step Back and the Stop detail call and WhatsApp tiles) each
// render a tap box of at least 44x44 (WCAG 2.2 SC 2.5.8, the FieldOps rule
// `mobile-a11y.touch-target-too-small`) with the glyph centred. hitSlop does
// not change the rendered box on web, so the box itself must be large enough.
// Design ruling (8 Dec): the box sits fully inside its bar and overlaps neither
// the title nor any other tappable element, and the title keeps its place.
// jsdom does no layout, so the geometry is checked on the style props the
// components pass to React Native, which are the same on web and native.
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { MIN_TOUCH_TARGET_PX } from "../../../apps/fieldops/src/mobile-a11y-audit";
import type { MobileV2PodPolicy } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { FxIconButton, type FxIconButtonProps } from "../../../apps/fieldops/src/mobile-v2-primitives";
import { FxAppBar, type FxAppBarProps } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2StopScreen, type MobileV2StopDetail } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_DIMENSIONS, MOBILE_V2_SPACING, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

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
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
// Record the props each screen passes to FxIconButton; it still renders.
const mockIconButtons: FxIconButtonProps[] = [];
jest.mock("../../../apps/fieldops/src/mobile-v2-primitives", () => {
  const actual = jest.requireActual<typeof import("../../../apps/fieldops/src/mobile-v2-primitives")>(
    "../../../apps/fieldops/src/mobile-v2-primitives",
  );
  return {
    ...actual,
    FxIconButton: (props: FxIconButtonProps) => {
      mockIconButtons.push(props);
      return actual.FxIconButton(props);
    },
  };
});

type Locale = "en-SA" | "ar-SA";
type Style = Readonly<Record<string, unknown>>;
type AnyElement = React.ReactElement<Readonly<Record<string, unknown>>>;

const LOCALES: ReadonlyArray<readonly [Locale, FieldOpsStrings]> = [
  ["en-SA", EN_STRINGS],
  ["ar-SA", AR_STRINGS],
];
// The app bar draws its lead glyphs at 22px; before #2177 that was the lead's slot.
const LEAD_GLYPH_PX = 22;
// The POD step header's Back was a 36px box with an 8px start overhang.
const POD_BACK_SLOT_PX = 28;
// The Stop detail call and WhatsApp tiles are 38px.
const STOP_TILE_PX = 38;

const theme = MOBILE_V2_THEMES.hivis;
const podPolicy: MobileV2PodPolicy = { version: 1, methods: ["photo"], failReasons: [], codCurrency: "SAR" };
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

beforeEach(() => {
  mockIconButtons.length = 0;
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

function geometry(props: FxIconButtonProps): Geometry {
  const pressable = (jest.requireActual("../../../apps/fieldops/src/mobile-v2-primitives") as {
    readonly FxIconButton: (p: FxIconButtonProps) => AnyElement;
  }).FxIconButton(props);
  const style = pressable.props.style as Style;
  const num = (key: string): number => (typeof style[key] === "number" ? (style[key] as number) : Number.NaN);
  const width = num("minWidth");
  const marginStart = num("marginStart");
  const marginEnd = num("marginEnd");
  return {
    label: props.accessibilityLabel,
    width,
    height: num("minHeight"),
    startGrowth: -marginStart,
    endGrowth: -marginEnd,
    footprint: width + marginStart + marginEnd,
    centred: style.alignItems === "center" && style.justifyContent === "center",
    otherMargins: Object.keys(style).filter((key) => key.startsWith("margin") && key !== "marginStart" && key !== "marginEnd"),
  };
}

function recorded(label: string): Geometry {
  const props = [...mockIconButtons].reverse().find((entry) => entry.accessibilityLabel === label);
  if (props === undefined) throw new Error(`Expected an FxIconButton named ${label}`);
  return geometry(props);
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
  expect({ label: g.label, start: g.startGrowth <= startRoom, end: g.endGrowth <= endRoom })
    .toEqual({ label: g.label, start: true, end: true });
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
      const barStyle = bar.props.style as Style;
      const [lead, title] = childElements(bar);
      expect(lead.type).toBe(FxIconButton);
      expect(lead.props.accessibilityLabel).toBe(label);
      // The title column follows the lead, and the bar centres its row vertically with no fixed height.
      expect((title.props.style as Style).flex).toBe(1);
      expect(barStyle.alignItems).toBe("center");
      expect([barStyle.height, barStyle.maxHeight]).toEqual([undefined, undefined]);

      const g = geometry(lead.props as unknown as FxIconButtonProps);
      expectTapBox(g, LEAD_GLYPH_PX);
      // Start growth stays in the bar's padding; end growth stays in the gap before the title.
      expectWithin(g, barStyle.paddingHorizontal as number, barStyle.columnGap as number);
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
      const barStyle = bar.props.style as Style;
      const rail = childElements(bar).at(-1);
      const action = rail === undefined ? undefined : childElements(rail)[0];
      expect(action?.props.accessibilityLabel).toBe(strings.actionAccessibility.openRouteMap);

      const g = geometry(action?.props as unknown as FxIconButtonProps);
      expectTapBox(g, MOBILE_V2_DIMENSIONS.appBarActionSlot);
      expectWithin(g, barStyle.columnGap as number, barStyle.paddingHorizontal as number);
    });
  });

  test.each(LOCALES)("%s: the POD step Back is a 44x44 box that does not overlap the step title", (locale, strings) => {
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
    expect(screen.getByRole("button", { name: strings.shell.back })).toBeTruthy();
    const g = recorded(strings.shell.back);
    expectTapBox(g, POD_BACK_SLOT_PX);
    // The step header has 16px side padding and a 10px gap before the title.
    expectWithin(g, MOBILE_V2_SPACING["4xl"], MOBILE_V2_SPACING.xl);
  });

  test.each(LOCALES)("%s: the Stop detail call and WhatsApp tiles sit in 44x44 boxes", (locale, strings) => {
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
    render(React.createElement(MobileV2StopScreen, { theme, stop, locale, onPodSubmit: () => undefined }));
    for (const label of [strings.detail.call, strings.stop.whatsapp]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
      const g = recorded(label);
      expectTapBox(g, STOP_TILE_PX);
      // The tiles stack in a column (no vertical overhang, so their boxes never overlap) after a 10px row gap.
      expectWithin(g, MOBILE_V2_SPACING.xl, MOBILE_V2_SPACING.xl);
    }
  });
});

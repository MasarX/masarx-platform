/** @jest-environment jsdom */
// #657: FieldOps LTR text primitive (`FxLtrText`) enforces LTR direction on
// both web (`dir="ltr"`) and native (`writingDirection: "ltr"`) in Arabic RTL
// without `@ts-expect-error` on `dir` anywhere in `apps/fieldops/src/`.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const FIELDOPS_ROOT = path.resolve(__dirname, "../../../apps/fieldops");
const FIELDOPS_SRC = path.resolve(FIELDOPS_ROOT, "src");
const reactNativeWeb = jest.requireActual<Record<string, unknown>>("react-native-web");
const jsxRuntime = jest.requireActual<Record<string, unknown>>("react/jsx-runtime");
const jsxDevRuntime = jest.requireActual<Record<string, unknown>>("react/jsx-dev-runtime");

const theme = MOBILE_V2_THEMES.hivis;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

type StyleRecord = Record<string, unknown>;

type NativeHostProps = {
  readonly children?: unknown;
  readonly style?: unknown;
  readonly dir?: string;
  readonly testID?: string;
};

function flattenStyle(style: unknown): StyleRecord {
  if (typeof style === "function") {
    return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  }
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return style !== null && typeof style === "object" ? { ...(style as StyleRecord) } : {};
}

function host(name: string) {
  return function NativeHost({ children, style, dir, testID }: NativeHostProps): React.ReactElement {
    const content =
      typeof children === "function"
        ? (children as (state: { pressed: boolean }) => unknown)({ pressed: false })
        : children;
    return React.createElement(
      "div",
      {
        "data-host": name,
        "data-testid": testID,
        "data-dir": dir,
        "data-style": JSON.stringify(flattenStyle(style)),
      },
      content as React.ReactNode,
    );
  };
}

function createNativeMock(os: "ios" | "android" | null): Record<string, unknown> {
  return {
    I18nManager: { isRTL: true, allowRTL: () => undefined, forceRTL: () => undefined },
    ...(os === null
      ? {}
      : {
          Platform: {
            OS: os,
            select: (options: Record<string, unknown>) => options[os] ?? options.default,
          },
        }),
    Pressable: host("Pressable"),
    StyleSheet: {
      create: <T,>(styles: T): T => styles,
      flatten: flattenStyle,
      hairlineWidth: 1,
    },
    Text: host("Text"),
    View: host("View"),
  };
}

function createSvgMock(): Record<string, unknown> {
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
}

function mockSharedReactAndSvg(): void {
  const runtimeEntries: ReadonlyArray<readonly [string, unknown]> = [
    ["react", React],
    ["react/jsx-runtime", jsxRuntime],
    ["react/jsx-dev-runtime", jsxDevRuntime],
  ];
  for (const [pkg, mod] of runtimeEntries) {
    jest.doMock(pkg, () => mod);
    try {
      jest.doMock(require.resolve(pkg, { paths: [FIELDOPS_ROOT] }), () => mod);
    } catch {
      // Covered by module-name mock when workspace dependencies are hoisted.
    }
  }
  jest.doMock("react-native-svg", createSvgMock);
  try {
    jest.doMock(require.resolve("react-native-svg", { paths: [FIELDOPS_ROOT] }), createSvgMock);
  } catch {
    // Covered by module-name mock when workspace dependencies are hoisted.
  }
}

function mockReactNative(factory: () => Record<string, unknown>): void {
  jest.doMock("react-native", factory);
  jest.doMock("../../../apps/fieldops/node_modules/react-native", factory, { virtual: true });
  try {
    jest.doMock(require.resolve("react-native", { paths: [FIELDOPS_ROOT] }), factory);
  } catch {
    // Covered by module-name mock when workspace dependencies are hoisted.
  }
}

function loadFieldOpsPrimitives(mode: "web" | "ios" | "android" | "no-platform") {
  jest.resetModules();
  mockSharedReactAndSvg();
  mockReactNative(
    mode === "web" ? () => reactNativeWeb : () => createNativeMock(mode === "no-platform" ? null : mode),
  );
  const primitives =
    require("../../../apps/fieldops/src/mobile-v2-primitives") as typeof import("../../../apps/fieldops/src/mobile-v2-primitives");
  const themeContext =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  return { ...primitives, ...themeContext };
}

function styleOf(el: Element): StyleRecord {
  return JSON.parse(el.getAttribute("data-style") ?? "{}") as StyleRecord;
}

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

afterEach(cleanup);

describe("FieldOps V2 FxLtrText primitive (#657)", () => {
  test("web path in Arabic RTL sets dir='ltr' on FxLtrText, FxChip and FxMetric fraction units", () => {
    const { FxChip, FxLtrText, FxMetric, MobileV2ThemeProvider } = loadFieldOpsPrimitives("web");
    const view = render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: {
          ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
          locale: "ar-SA",
          direction: localeDirectionDefault("ar-SA"),
        },
        children: React.createElement(
          React.Fragment,
          null,
          React.createElement(
            FxLtrText,
            { testID: "ltr-amount", style: { fontSize: 18 } },
            "+١٨ ﷼",
          ),
          React.createElement(FxChip, { theme }, "١٢٠ ﷼"),
          React.createElement(FxMetric, {
            theme,
            label: "تم التسليم",
            value: "١٧",
            unit: "/٢١",
          }),
        ),
      }),
    );

    const root = view.container.querySelector("[lang='ar-SA']");
    expect(root?.getAttribute("dir")).toBe("rtl");

    const amountEl = view.getByTestId("ltr-amount");
    expect(amountEl.getAttribute("dir")).toBe("ltr");
    expect(amountEl.textContent).toBe("+١٨ ﷼");

    const chipTextEl = view.getByText("١٢٠ ﷼");
    expect(chipTextEl.getAttribute("dir")).toBe("ltr");

    const unitEl = view.getByText("/٢١");
    expect(unitEl.getAttribute("dir")).toBe("ltr");
  });

  test.each(["ios", "android"] as const)(
    "native %s path in Arabic RTL sets writingDirection='ltr' without forwarding web-only dir",
    (os) => {
      const { FxChip, FxLtrText, FxMetric, MobileV2ThemeProvider } = loadFieldOpsPrimitives(os);
      const view = render(
        React.createElement(MobileV2ThemeProvider, {
          storage,
          initialPrefs: {
            ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
            locale: "ar-SA",
            direction: localeDirectionDefault("ar-SA"),
          },
          children: React.createElement(
            React.Fragment,
            null,
            React.createElement(
              FxLtrText,
              { testID: "native-plain", style: { color: "#111111" } },
              "+١٨ ﷼",
            ),
            React.createElement(
              FxLtrText,
              {
                testID: "native-array",
                dir: "ltr",
                style: [{ color: "#222222" }, { writingDirection: "rtl" }],
              },
              "١٧/٢١",
            ),
            React.createElement(FxLtrText, { testID: "native-unstyled" }, "MX-1042"),
            React.createElement(FxChip, { theme }, "١٢٠ ﷼"),
            React.createElement(FxMetric, {
              theme,
              label: "تم التسليم",
              value: "١٧",
              unit: "/٢١",
            }),
          ),
        }),
      );

      const plain = view.getByTestId("native-plain");
      expect(plain.getAttribute("data-host")).toBe("Text");
      expect(plain.getAttribute("data-dir")).toBeNull();
      expect(styleOf(plain)).toMatchObject({ color: "#111111", writingDirection: "ltr" });

      const arrayed = view.getByTestId("native-array");
      expect(arrayed.getAttribute("data-dir")).toBeNull();
      expect(styleOf(arrayed)).toMatchObject({ color: "#222222", writingDirection: "ltr" });

      const unstyled = view.getByTestId("native-unstyled");
      expect(unstyled.getAttribute("data-dir")).toBeNull();
      expect(styleOf(unstyled).writingDirection).toBe("ltr");

      const chipText = view.getByText("١٢٠ ﷼");
      expect(chipText.getAttribute("data-dir")).toBeNull();
      expect(styleOf(chipText).writingDirection).toBe("ltr");

      const unitText = view.getByText("/٢١");
      expect(unitText.getAttribute("data-dir")).toBeNull();
      expect(styleOf(unitText).writingDirection).toBe("ltr");
    },
  );

  test("falls back safely to native writingDirection='ltr' when a test mock omits Platform", () => {
    const { FxLtrText } = loadFieldOpsPrimitives("no-platform");
    const view = render(React.createElement(FxLtrText, { testID: "no-platform-ltr" }, "١٢٠ ﷼"));
    const el = view.getByTestId("no-platform-ltr");
    expect(el.getAttribute("data-dir")).toBeNull();
    expect(styleOf(el).writingDirection).toBe("ltr");
  });

  test("FxChip keeps Arabic-leading prose chips RTL on web and native while numeric chips stay LTR (#2063)", () => {
    const arPill = "المبلغ المتوقع: \u2068١٬٢٤٠ SAR\u2069";
    const enPill = "\u20681,240 SAR\u2069 expected";

    const web = loadFieldOpsPrimitives("web");
    const webView = render(
      React.createElement(web.MobileV2ThemeProvider, {
        storage,
        initialPrefs: {
          ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
          locale: "ar-SA",
          direction: localeDirectionDefault("ar-SA"),
        },
        children: React.createElement(
          React.Fragment,
          null,
          React.createElement(web.FxChip, { theme }, arPill),
          React.createElement(web.FxChip, { theme }, enPill),
          React.createElement(web.FxChip, { theme }, "١٢٠ د.إ"),
          React.createElement(web.FxChip, { theme, dir: "ltr" }, "المتوقع"),
        ),
      }),
    );

    expect(webView.getByText(arPill).getAttribute("dir")).toBe("rtl");
    expect(webView.getByText(enPill).getAttribute("dir")).toBe("ltr");
    expect(webView.getByText("١٢٠ د.إ").getAttribute("dir")).toBe("ltr");
    expect(webView.getByText("المتوقع").getAttribute("dir")).toBe("ltr");
    webView.unmount();

    for (const os of ["ios", "android"] as const) {
      const native = loadFieldOpsPrimitives(os);
      const nativeView = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(native.FxChip, { theme }, arPill),
          React.createElement(native.FxChip, { theme }, "١٢٠ د.إ"),
        ),
      );
      const arChip = nativeView.getByText(arPill);
      expect(arChip.getAttribute("data-dir")).toBeNull();
      expect(styleOf(arChip).writingDirection).toBe("rtl");

      const amountChip = nativeView.getByText("١٢٠ د.إ");
      expect(amountChip.getAttribute("data-dir")).toBeNull();
      expect(styleOf(amountChip).writingDirection).toBe("ltr");
      nativeView.unmount();
    }
  });

  test("no @ts-expect-error for dir remains anywhere in apps/fieldops/src", () => {
    const files = collectTsFiles(FIELDOPS_SRC);
    expect(files.length).toBeGreaterThan(50);

    const offenders: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        if (!line.includes("@ts-expect-error")) continue;
        const nextLine = lines[i + 1] ?? "";
        if (/\bdir\b/.test(line) || /\bdir\s*=/.test(nextLine)) {
          offenders.push(`${path.relative(FIELDOPS_SRC, file)}:${i + 1}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

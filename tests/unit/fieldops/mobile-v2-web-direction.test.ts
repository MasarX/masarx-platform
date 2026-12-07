/** @jest-environment jsdom */
// #1119: on web, the FieldOps V2 theme provider applies the display locale's
// direction at the root. react-native-web ignores I18nManager.forceRTL, so the
// provider's root element and the document element carry `dir` and `lang`,
// and both follow a locale change without a reload. Checked on the rendered DOM.
// react-native-web's StyleSheet reads browser globals such as ShadowRoot when it
// loads, so the file runs in the jsdom environment rather than a hand-built window.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MobileV2ThemeProvider, useMobileV2Theme } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The provider must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

describe("FieldOps V2 web layout direction", () => {
  test.each([
    ["ar-SA", "rtl"],
    ["en-SA", "ltr"],
  ] as const)("locale %s gives the web root dir=%s", (locale, dir) => {
    const view = render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
        children: React.createElement("span", { "data-testid": "probe" }),
      }),
    );
    const root = view.getByTestId("probe").closest("[dir]");
    expect(root?.getAttribute("dir")).toBe(dir);
    expect(root?.getAttribute("lang")).toBe(locale);
    expect(document.documentElement.dir).toBe(dir);
    expect(document.documentElement.lang).toBe(locale);
    view.unmount();
  });

  test("changing the locale updates dir and lang without a reload", () => {
    const handle: { setLocale?: (locale: "en-SA" | "ar-SA") => void } = {};
    function Probe(): React.ReactElement {
      handle.setLocale = useMobileV2Theme().setLocale;
      return React.createElement("span", { "data-testid": "probe" });
    }
    const view = render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        children: React.createElement(Probe),
      }),
    );
    const rootDir = () => view.getByTestId("probe").closest("[dir]");
    expect(rootDir()?.getAttribute("dir")).toBe("ltr");

    act(() => handle.setLocale?.("ar-SA"));
    expect(rootDir()?.getAttribute("dir")).toBe("rtl");
    expect(rootDir()?.getAttribute("lang")).toBe("ar-SA");
    expect(document.documentElement.dir).toBe("rtl");
    expect(document.documentElement.lang).toBe("ar-SA");

    act(() => handle.setLocale?.("en-SA"));
    expect(rootDir()?.getAttribute("dir")).toBe("ltr");
    expect(rootDir()?.getAttribute("lang")).toBe("en-SA");
    expect(document.documentElement.dir).toBe("ltr");
    expect(document.documentElement.lang).toBe("en-SA");
    view.unmount();
  });

  test("MobileV2ThemeProvider is the only FieldOps source that writes document dir or lang", () => {
    const fieldopsDir = resolve(__dirname, "../../../apps/fieldops");
    const src = (readdirSync(resolve(fieldopsDir, "src"), { recursive: true }) as string[])
      .map((file) => `src/${file.replace(/\\/g, "/")}`)
      .filter((file) => /\.[jt]sx?$/.test(file));
    expect(src).toEqual(
      expect.arrayContaining(["src/mobile-v2-theme-context.tsx", expect.stringMatching(/^src\/(components|screens)\//)]),
    );
    const writerPattern = /documentElement[\s\S]{0,120}(?:\.(?:dir|lang)\s*=|\.setAttribute\(\s*["'](?:dir|lang)["'])/;
    const writers = ["App.tsx", ...src].filter((file) =>
      writerPattern.test(readFileSync(resolve(fieldopsDir, file), "utf8")),
    );
    expect(writers).toEqual(["src/mobile-v2-theme-context.tsx"]);
  });
});

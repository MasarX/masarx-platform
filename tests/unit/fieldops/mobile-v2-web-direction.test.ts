// #1119: on web, the FieldOps V2 theme provider applies the display locale's
// direction at the root. react-native-web ignores I18nManager.forceRTL, so the
// provider's root element and the document element carry `dir` and `lang`,
// and both follow a locale change without a reload. Checked on the rendered DOM.
import type * as React from "react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";

type ThemeContextModule = typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
type PrefsModule = typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function withWebRender(
  run: (tools: {
    ReactRuntime: typeof React;
    testing: typeof import("@testing-library/react");
    themeContext: ThemeContextModule;
    prefs: PrefsModule;
  }) => void,
): void {
  const { installJsdomForHooks } = require("./jsdom-hook-env") as typeof import("./jsdom-hook-env");
  const restoreGlobals = installJsdomForHooks();
  try {
    jest.doMock("react-native", () => jest.requireActual("react-native-web"));
    run({
      ReactRuntime: require("react") as typeof React,
      testing: require("@testing-library/react") as typeof import("@testing-library/react"),
      themeContext: require("../../../apps/fieldops/src/mobile-v2-theme-context") as ThemeContextModule,
      prefs: require("../../../apps/fieldops/src/mobile-v2-display-prefs") as PrefsModule,
    });
  } finally {
    restoreGlobals();
  }
}

describe("FieldOps V2 web layout direction", () => {
  test.each([
    ["ar-SA", "rtl"],
    ["en-SA", "ltr"],
  ] as const)("locale %s gives the web root dir=%s", (locale, dir) => {
    withWebRender(({ ReactRuntime, testing, themeContext, prefs }) => {
      const view = testing.render(
        ReactRuntime.createElement(themeContext.MobileV2ThemeProvider, {
          storage,
          initialPrefs: { ...prefs.MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: prefs.localeDirectionDefault(locale) },
          children: ReactRuntime.createElement("span", { "data-testid": "probe" }),
        }),
      );
      const root = view.getByTestId("probe").closest("[dir]");
      expect(root?.getAttribute("dir")).toBe(dir);
      expect(root?.getAttribute("lang")).toBe(locale);
      expect(document.documentElement.dir).toBe(dir);
      expect(document.documentElement.lang).toBe(locale);
      view.unmount();
    });
  });

  test("changing the locale updates dir and lang without a reload", () => {
    withWebRender(({ ReactRuntime, testing, themeContext, prefs }) => {
      const handle: { setLocale?: (locale: "en-SA" | "ar-SA") => void } = {};
      function Probe(): React.ReactElement {
        handle.setLocale = themeContext.useMobileV2Theme().setLocale;
        return ReactRuntime.createElement("span", { "data-testid": "probe" });
      }
      const view = testing.render(
        ReactRuntime.createElement(themeContext.MobileV2ThemeProvider, {
          storage,
          initialPrefs: prefs.MOBILE_V2_DEFAULT_DISPLAY_PREFS,
          children: ReactRuntime.createElement(Probe),
        }),
      );
      const rootDir = () => view.getByTestId("probe").closest("[dir]");
      expect(rootDir()?.getAttribute("dir")).toBe("ltr");

      testing.act(() => handle.setLocale?.("ar-SA"));
      expect(rootDir()?.getAttribute("dir")).toBe("rtl");
      expect(rootDir()?.getAttribute("lang")).toBe("ar-SA");
      expect(document.documentElement.dir).toBe("rtl");
      expect(document.documentElement.lang).toBe("ar-SA");

      testing.act(() => handle.setLocale?.("en-SA"));
      expect(rootDir()?.getAttribute("dir")).toBe("ltr");
      expect(rootDir()?.getAttribute("lang")).toBe("en-SA");
      expect(document.documentElement.dir).toBe("ltr");
      expect(document.documentElement.lang).toBe("en-SA");
      view.unmount();
    });
  });
});

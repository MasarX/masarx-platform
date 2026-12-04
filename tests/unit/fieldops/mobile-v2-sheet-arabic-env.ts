// Shared by the #1530 sheet copy tests: renders a FieldOps V2 sheet inside the
// theme provider in a given display locale, and lists any Latin text left on
// the page. The test file must mock react-native with react-native-web and
// use the jsdom environment, as mobile-v2-sheet-copy-arabic.test.ts does.
import * as React from "react";
import { render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

export type SheetLocale = "en-SA" | "ar-SA";

export const theme = MOBILE_V2_THEMES.hivis;
export const noop = () => undefined;

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

export function renderIn(locale: SheetLocale, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  );
}

/** Visible text, accessible names and placeholders that still hold Latin words. */
export function untranslated(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) values.push(node.textContent ?? "");
  for (const el of Array.from(document.body.querySelectorAll("[aria-label],[placeholder]"))) {
    values.push(el.getAttribute("aria-label") ?? "", el.getAttribute("placeholder") ?? "");
  }
  return values.filter((value) => /[A-Za-z]{2,}/.test(value));
}

export function expectArabicRtl(): void {
  expect(untranslated()).toEqual([]);
  expect(document.documentElement.dir).toBe("rtl");
}

/** Hand-typed CLDR Arabic forms: zero, one, two, few (3-10), many (11-99), other (100). */
export const PLURAL_COUNTS = [0, 1, 2, 3, 11, 100] as const;

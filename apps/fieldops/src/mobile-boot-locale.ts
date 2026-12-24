// The language of the screens before the V2 driver shell: sign-in, loading and
// session messages. It is the shell's own saved language, so a choice made at
// sign-in stays after it, and a choice made in the shell stays after sign-out.

import * as React from "react";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import { resolveLocaleCode } from "./i18n";
import {
  MOBILE_V2_KV_KEYS,
  resolveMobileV2LocaleCode,
  saveMobileV2Locale,
  type MobileV2LocaleCode,
} from "./mobile-v2-display-prefs";

/** The saved language, else the build's; an Arabic build saves it so the shell opens in Arabic too. */
export async function loadFieldOpsBootLocale(
  storage: MobileStorageAdapter,
  configuredLocale: string,
): Promise<MobileV2LocaleCode> {
  const saved = await Promise.resolve(storage.getItem(MOBILE_V2_KV_KEYS.locale)).catch(() => null);
  if (typeof saved === "string" && saved.trim() !== "") return resolveMobileV2LocaleCode(saved);
  if (resolveLocaleCode(configuredLocale) !== "ar") return "en-SA";
  await saveMobileV2Locale(storage, "ar-SA");
  return "ar-SA";
}

/** Null until the saved language is read. A sign-in or sign-out reads it again. */
export function useFieldOpsBootLocale(
  storage: MobileStorageAdapter,
  configuredLocale: string,
  signedIn: boolean,
): readonly [MobileV2LocaleCode | null, (locale: MobileV2LocaleCode) => void] {
  const [locale, setLocale] = React.useState<MobileV2LocaleCode | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    void loadFieldOpsBootLocale(storage, configuredLocale).then((next) => {
      if (!cancelled) setLocale(next);
    });
    return () => { cancelled = true; };
  }, [storage, configuredLocale, signedIn]);
  return [locale, setLocale];
}

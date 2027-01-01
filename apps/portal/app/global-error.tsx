"use client";

import { NextIntlClientProvider } from "next-intl";
import { getPublicConfig, getUiDefaults } from "@masarx/config";
import { resolveLocaleDir } from "../../shared/i18n/direction";
import arApp from "../messages/ar.json";
import enApp from "../messages/en.json";
import ar from "../messages/areas/ar/frame.json";
import en from "../messages/areas/en/frame.json";
import { resolvePortalAppName } from "./_frame/app-name";
import { BrandMark } from "../../../packages/ui/src/brand-mark";
import { asLocale, LOCALE_COOKIE } from "./_frame/locale";
import { PageError } from "./_frame/page-error";
import "./globals.css";

function readClientLocale(): string | null {
  if (typeof document === "undefined") return null;
  const cookieEntry = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${LOCALE_COOKIE}=`));
  let rawCookie: string | null = null;
  if (cookieEntry) {
    try {
      rawCookie = decodeURIComponent(cookieEntry.slice(LOCALE_COOKIE.length + 1));
    } catch {
      rawCookie = null;
    }
  }
  const fromCookie = asLocale(rawCookie);
  if (fromCookie) return fromCookie;
  const htmlLang = document.documentElement?.lang?.trim().toLowerCase().split("-")[0];
  return asLocale(htmlLang);
}

/** The root layout itself failed, so nothing of it can be used here. */
export default function GlobalError(props: { error: Error & { digest?: string }; reset: () => void }) {
  let locale = "en";
  let appName = "MasarX";
  try {
    ({ locale, appName } = getPublicConfig());
  } catch {
    // The settings may be what failed.
  }
  const clientLocale = readClientLocale();
  if (clientLocale) locale = clientLocale;
  const frame = locale.startsWith("ar") ? ar : en;
  const brand = resolvePortalAppName({
    locale,
    configuredName: appName,
    localizedTitle: locale.startsWith("ar") ? arApp.app.title : enApp.app.title,
  });
  return (
    <html lang={locale} dir={resolveLocaleDir(locale, getUiDefaults().rtlLocales)}>
      <body>
        <NextIntlClientProvider locale={locale} messages={{ portal: { frame } }}>
          <div className="flex min-h-dvh flex-col bg-ui-paper text-ui-ink">
            <header className="ui-chrome-surface flex h-14 items-center gap-2 px-4 text-[15px] font-semibold">
              <BrandMark />
              <bdi>{brand}</bdi>
            </header>
            <main className="flex flex-1 flex-col px-4 py-8">
              <PageError {...props} />
            </main>
          </div>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}

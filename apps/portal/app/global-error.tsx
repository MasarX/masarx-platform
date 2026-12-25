"use client";

import { NextIntlClientProvider } from "next-intl";
import { getPublicConfig, getUiDefaults } from "@masarx/config";
import { resolveLocaleDir } from "../../shared/i18n/direction";
import ar from "../messages/areas/ar/frame.json";
import en from "../messages/areas/en/frame.json";
import { BrandMark } from "./_frame/brand";
import { PageError } from "./_frame/page-error";
import "./globals.css";

/** The root layout itself failed, so nothing of it can be used here. */
export default function GlobalError(props: { error: Error & { digest?: string }; reset: () => void }) {
  let locale = "en";
  let appName = "MasarX";
  try {
    ({ locale, appName } = getPublicConfig());
  } catch {
    // The settings may be what failed.
  }
  const frame = locale.startsWith("ar") ? ar : en;
  return (
    <html lang={locale} dir={resolveLocaleDir(locale, getUiDefaults().rtlLocales)}>
      <body>
        <NextIntlClientProvider locale={locale} messages={{ portal: { frame } }}>
          <div className="flex min-h-dvh flex-col bg-ui-paper text-ui-ink">
            <header className="ui-chrome-surface flex h-14 items-center gap-2 px-4 text-[15px] font-semibold">
              <BrandMark />
              <bdi>{appName}</bdi>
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

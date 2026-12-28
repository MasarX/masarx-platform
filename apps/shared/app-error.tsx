"use client";

import * as React from "react";
import {
  AppShell,
  ErrorState,
  PageContainer,
  reportClientError,
} from "@masarx/ui/client";
import { getPublicConfig, getUiDefaults } from "@masarx/config";
import { resolveRequestIdFromDigest } from "../../packages/ui/src/reporting";
import { resolveLocaleDir } from "./i18n/direction";

type ErrorPageProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

type AppErrorContext = {
  appName: string;
  locale: string;
  dir: "rtl" | "ltr";
  layoutMode: "full" | "contained";
  layoutMaxWidth: string;
};

function readDocumentLocale(): string {
  if (typeof document === "undefined") return "";
  const dataLocale = document.documentElement?.dataset?.uiLocale?.trim();
  if (dataLocale) return dataLocale;
  return document.documentElement?.lang?.trim() || "";
}

function resolveAppErrorContext(): AppErrorContext {
  const docLang = readDocumentLocale();
  try {
    const config = getPublicConfig();
    const uiDefaults = getUiDefaults();
    const locale = docLang || config.locale;
    return {
      appName: config.appName,
      locale,
      dir: resolveLocaleDir(locale, uiDefaults.rtlLocales),
      layoutMode: uiDefaults.layout.mode,
      layoutMaxWidth: uiDefaults.layout.maxWidth,
    };
  } catch {
    const uiDefaults = getUiDefaults();
    const fallbackLocale = docLang || "en";
    return {
      appName: "App",
      locale: fallbackLocale,
      dir: resolveLocaleDir(fallbackLocale, uiDefaults.rtlLocales),
      layoutMode: uiDefaults.layout.mode,
      layoutMaxWidth: uiDefaults.layout.maxWidth,
    };
  }
}

function AppErrorContent({
  error,
  reset,
  locale,
}: ErrorPageProps & { locale?: string }) {
  React.useEffect(() => {
    reportClientError(error, {
      context: "AppErrorPage",
      digest: error.digest,
      requestId: resolveRequestIdFromDigest(error.digest),
      includeDetails: false,
    });
  }, [error]);

  return (
    <PageContainer className="space-y-6">
      <ErrorState error={error} onAction={reset} locale={locale} />
    </PageContainer>
  );
}

export function AppErrorPage(props: ErrorPageProps) {
  return <AppErrorContent {...props} />;
}

export function AppGlobalErrorPage(props: ErrorPageProps) {
  const { locale, dir, appName, layoutMode, layoutMaxWidth } = resolveAppErrorContext();
  return (
    <html lang={locale} dir={dir}>
      <body>
        <AppShell
          appName={appName}
          layout={layoutMode}
          layoutMaxWidth={layoutMaxWidth}
        >
          <AppErrorContent {...props} locale={locale} />
        </AppShell>
      </body>
    </html>
  );
}

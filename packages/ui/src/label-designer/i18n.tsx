"use client";

import * as React from "react";
import { useLocale } from "next-intl";
import { createUiTranslator, resolveUiLocale } from "../i18n";

const LabelDesignerLocaleContext = React.createContext<string | undefined>(undefined);

export function LabelDesignerLocaleProvider({
  locale,
  children,
}: {
  locale?: string;
  children: React.ReactNode;
}) {
  return (
    <LabelDesignerLocaleContext.Provider value={locale}>
      {children}
    </LabelDesignerLocaleContext.Provider>
  );
}

export function useLabelDesignerLocale(explicitLocale?: string): string {
  const contextLocale = React.useContext(LabelDesignerLocaleContext);
  const nextIntlLocale = useLocale();
  if (explicitLocale) return resolveUiLocale(explicitLocale);
  if (contextLocale) return resolveUiLocale(contextLocale);
  const configuredLocale = resolveUiLocale();
  if (nextIntlLocale && (nextIntlLocale !== "en" || configuredLocale === "en")) {
    return resolveUiLocale(nextIntlLocale);
  }
  return configuredLocale;
}

export function useLabelDesignerTranslator(namespace: string, explicitLocale?: string) {
  const locale = useLabelDesignerLocale(explicitLocale);
  return React.useMemo(() => createUiTranslator(namespace, { locale }), [namespace, locale]);
}

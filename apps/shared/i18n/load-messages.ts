import type { AbstractIntlMessages } from "next-intl";
import { resolveUiMessages } from "@masarx/config";
import {
  mergeIntlMessages,
  unwrapMessages,
  type MessagesImport,
} from "./messages";

export type SupportedLocale = "en" | "ar";

const UI_MESSAGES: Record<SupportedLocale, AbstractIntlMessages> = {
  en: resolveUiMessages("en") as AbstractIntlMessages,
  ar: resolveUiMessages("ar") as AbstractIntlMessages,
};

export function createLoadMessages(appMessages: Record<SupportedLocale, MessagesImport>) {
  const merged: Record<SupportedLocale, AbstractIntlMessages> = {
    en: mergeIntlMessages(
      UI_MESSAGES.en,
      unwrapMessages(appMessages.en as MessagesImport)
    ),
    ar: mergeIntlMessages(
      UI_MESSAGES.ar,
      unwrapMessages(appMessages.ar as MessagesImport)
    ),
  };

  return async function loadMessages(locale: string): Promise<AbstractIntlMessages> {
    const normalized = String(locale || "en").toLowerCase();
    const localeKey = (normalized.split("-")[0] || "en") as SupportedLocale;
    return merged[localeKey] ?? merged.en;
  };
}

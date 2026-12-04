import { createTranslator, type AbstractIntlMessages } from "next-intl";
import { formatRelativeTime, getPublicConfig, resolveUiMessages } from "@masarx/config";
import type { UiNavigation, UiNavigationItem } from "@masarx/api";

type UiTranslatorOptions = {
  locale?: string;
  messages?: AbstractIntlMessages;
};

const hasMessages = (messages: AbstractIntlMessages | undefined) =>
  !!messages && Object.keys(messages).length > 0;

export function resolveRowDisplayText(english: string, arabic: unknown, locale?: string | null) {
  const localeKey = typeof locale === "string" ? locale.toLowerCase().split("-")[0] : "";
  const translated = localeKey === "ar" && typeof arabic === "string" ? arabic.trim() : "";
  return translated || english;
}

export function localizeNavigation(input: UiNavigation, locale?: string | null): UiNavigation {
  const localizeItems = (items: UiNavigationItem[]): UiNavigationItem[] =>
    items.map((item) => ({
      ...item,
      label: resolveRowDisplayText(item.label, item.label_ar, locale),
      ...(Array.isArray(item.items) ? { items: localizeItems(item.items) } : {}),
    }));
  return {
    ...input,
    sections: input.sections.map((section) => ({
      ...section,
      label: resolveRowDisplayText(section.label, section.label_ar, locale),
      items: localizeItems(section.items),
    })),
  };
}

/** The configured UI locale; English when the public config cannot load. */
export function resolveUiLocale(): string {
  try {
    return getPublicConfig().locale || "en";
  } catch {
    return "en";
  }
}

/**
 * The organization's display time zone from ui_me_v1; UTC when it is missing, blank or unknown to this runtime's
 * Intl, as the server defaults it. The server accepts any zone in its own time zone data, which the browser may lack.
 */
export function resolveUiTimeZone(me: { timezone?: string | null } | null | undefined): string {
  const zone = typeof me?.timezone === "string" ? me.timezone.trim() : "";
  if (!zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/**
 * Time since an instant in the configured UI locale, through the shared rule (#1453), with its 7-day date in the
 * given display time zone; "" for an unreadable instant.
 */
export function formatUiRelativeTime(value: string | number | Date, timeZone: string, nowMs = Date.now()): string {
  return formatRelativeTime(new Date(value).getTime(), nowMs, resolveUiLocale(), timeZone) ?? "";
}

export function createUiTranslator(
  namespace?: string,
  options: UiTranslatorOptions = {}
) {
  const locale = options.locale ?? resolveUiLocale();
  const localeKey = locale.toLowerCase().split("-")[0] ?? locale.toLowerCase();
  const resolvedMessages = hasMessages(options.messages)
    ? options.messages
    : (resolveUiMessages(localeKey) as AbstractIntlMessages);
  return createTranslator<any>({
    locale,
    messages: resolvedMessages as any,
    namespace: namespace as any,
  });
}

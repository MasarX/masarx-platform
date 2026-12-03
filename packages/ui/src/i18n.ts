import { createTranslator, type AbstractIntlMessages } from "next-intl";
import { formatList, getPublicConfig, joinFields, resolveUiMessages } from "@masarx/config";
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

/** The given locale, else the configured one, else English: the same locale createUiTranslator uses. */
function resolveUiLocale(locale?: string | null): string {
  if (locale) return locale;
  try {
    return getPublicConfig().locale || "en";
  } catch {
    return "en";
  }
}

/** A visible list in the UI locale (see formatList). */
export function formatUiList(items: readonly string[]): string {
  return formatList(items, resolveUiLocale());
}

/** Distinct fields of one record in the UI locale (see joinFields), such as "name | code". */
export function joinUiFields(fields: readonly string[], separator: string): string {
  return joinFields(fields, separator, resolveUiLocale());
}

/** A number in the UI locale's digits, for numbers placed in text such as list items. */
export function formatUiNumber(value: number): string {
  return new Intl.NumberFormat(resolveUiLocale()).format(value);
}

export function createUiTranslator(
  namespace?: string,
  options: UiTranslatorOptions = {}
) {
  const locale = resolveUiLocale(options.locale);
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

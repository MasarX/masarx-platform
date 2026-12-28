import { createTranslator, type AbstractIntlMessages } from "next-intl";
import { formatList, formatRelativeTime, getPublicConfig, joinFields, resolveUiMessages } from "@masarx/config";
import type { UiNavigation, UiNavigationItem } from "@masarx/api";
import { getCachedDateTimeFormatter, getCachedNumberFormatter } from "./intl-cache";

type UiTranslatorOptions = {
  locale?: string;
  messages?: AbstractIntlMessages;
};

const hasMessages = (messages: AbstractIntlMessages | undefined) =>
  !!messages && Object.keys(messages).length > 0;

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;
type NavigationCatalogKind = "sections" | "items";
const cachedEnglishNavLabelToKey: Partial<Record<NavigationCatalogKind, Map<string, string>>> = {};

function readNavigationCatalogMap(
  localeKey: string,
  kind: NavigationCatalogKind
): Record<string, unknown> | null {
  try {
    const messages = resolveUiMessages(localeKey) as {
      ui?: { navigation?: Record<string, unknown> };
    };
    const raw = messages?.ui?.navigation?.[kind];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // Fall back to explicit row labels when shared messages are unavailable.
  }
  return null;
}

function getEnglishNavLabelToKeyMap(kind: NavigationCatalogKind): Map<string, string> {
  const cached = cachedEnglishNavLabelToKey[kind];
  if (cached) return cached;
  const map = new Map<string, string>();
  const englishMap = readNavigationCatalogMap("en", kind);
  if (englishMap) {
    for (const [key, value] of Object.entries(englishMap)) {
      if (typeof value !== "string") continue;
      const normalized = value.trim().toLowerCase();
      if (normalized && !map.has(normalized)) {
        map.set(normalized, key);
      }
    }
  }
  cachedEnglishNavLabelToKey[kind] = map;
  return map;
}

function resolveNavigationCatalogLabel(
  kind: NavigationCatalogKind,
  id: string | null | undefined,
  englishLabel: string,
  localeKey: string
): string | null {
  const catalog = readNavigationCatalogMap(localeKey, kind);
  if (!catalog) return null;

  const lookup = (candidate: string): string | null => {
    if (!candidate || !Object.prototype.hasOwnProperty.call(catalog, candidate)) {
      return null;
    }
    const entry = catalog[candidate];
    return typeof entry === "string" && entry.trim() ? entry.trim() : null;
  };

  if (typeof id === "string" && id.trim()) {
    const trimmedId = id.trim();
    const byId = lookup(trimmedId) ?? lookup(trimmedId.toLowerCase());
    if (byId) return byId;
  }

  const normalizedEnglish = typeof englishLabel === "string" ? englishLabel.trim().toLowerCase() : "";
  if (normalizedEnglish) {
    const matchedKey = getEnglishNavLabelToKeyMap(kind).get(normalizedEnglish);
    if (matchedKey) {
      const byEnglishLabel = lookup(matchedKey);
      if (byEnglishLabel) return byEnglishLabel;
    }
  }

  return null;
}

function resolveLocalizedNavigationLabel(
  kind: NavigationCatalogKind,
  id: string | null | undefined,
  english: string,
  arabic: unknown,
  locale?: string | null
): string {
  const localeKey = typeof locale === "string" ? locale.toLowerCase().split("-")[0] : "";
  const explicit = resolveRowDisplayText(english, arabic, locale);
  if (localeKey !== "ar") return explicit;
  const trimmedArabic = typeof arabic === "string" ? arabic.trim() : "";
  if (trimmedArabic) return trimmedArabic;
  if (typeof english === "string" && ARABIC_SCRIPT_RE.test(english)) return english;
  return resolveNavigationCatalogLabel(kind, id, english, localeKey) ?? explicit;
}

export function resolveRowDisplayText(english: string, arabic: unknown, locale?: string | null) {
  const localeKey = typeof locale === "string" ? locale.toLowerCase().split("-")[0] : "";
  const translated = localeKey === "ar" && typeof arabic === "string" ? arabic.trim() : "";
  return translated || english;
}

export function localizeNavigation(input: UiNavigation, locale?: string | null): UiNavigation {
  const localizeItems = (items: UiNavigationItem[]): UiNavigationItem[] =>
    items.map((item) => ({
      ...item,
      label: resolveLocalizedNavigationLabel("items", item.id, item.label, item.label_ar, locale),
      ...(Array.isArray(item.items) ? { items: localizeItems(item.items) } : {}),
    }));
  return {
    ...input,
    sections: input.sections.map((section) => ({
      ...section,
      label: resolveLocalizedNavigationLabel(
        "sections",
        section.id,
        section.label,
        section.label_ar,
        locale
      ),
      items: localizeItems(section.items),
    })),
  };
}

/** The given locale, else the configured UI locale, else English: the same locale createUiTranslator uses. */
export function resolveUiLocale(locale?: string | null): string {
  if (locale) return locale;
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
    getCachedDateTimeFormatter("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/** The zone the person reads times in: their own choice, else the organization's. For display only, never for typed times or days. */
export function resolveUiDisplayTimeZone(
  me: { timezone?: string | null; personal_timezone?: string | null } | null | undefined
): string {
  const own = me?.personal_timezone?.trim();
  if (own) {
    try {
      getCachedDateTimeFormatter("en", { timeZone: own });
      return own;
    } catch {
      // A zone this runtime does not know follows the organization.
    }
  }
  return resolveUiTimeZone(me);
}

/**
 * Time since an instant in the configured UI locale, through the shared rule (#1453), with its 7-day date in the
 * given display time zone; "" for an unreadable instant.
 */
export function formatUiRelativeTime(value: string | number | Date, timeZone: string, nowMs = Date.now()): string {
  return formatRelativeTime(new Date(value).getTime(), nowMs, resolveUiLocale(), timeZone) ?? "";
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
  return getCachedNumberFormatter(resolveUiLocale()).format(value);
}

/** The messages createUiTranslator reads: the given ones, else the shared catalog for the locale's language. */
export function resolveUiTranslatorMessages(options: UiTranslatorOptions = {}): AbstractIntlMessages {
  if (hasMessages(options.messages)) return options.messages!;
  const locale = resolveUiLocale(options.locale);
  const localeKey = locale.toLowerCase().split("-")[0] ?? locale.toLowerCase();
  return resolveUiMessages(localeKey) as AbstractIntlMessages;
}

export function createUiTranslator(
  namespace?: string,
  options: UiTranslatorOptions = {}
) {
  const locale = resolveUiLocale(options.locale);
  const resolvedMessages = resolveUiTranslatorMessages(options);
  return createTranslator<any>({
    locale,
    messages: resolvedMessages as any,
    namespace: namespace as any,
  });
}

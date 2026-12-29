import * as React from "react";

// Jest 29's CommonJS runtime cannot load next-intl's ESM formatter. Node can.
const { IntlMessageFormat } = process.getBuiltinModule("module")
  .createRequire(__filename)("intl-messageformat") as typeof import("intl-messageformat");

type Messages = Record<string, unknown>;
type TranslationValues = Record<string, unknown> | undefined;

type IntlContextValue = {
  locale: string;
  messages: Messages;
};

const IntlContext = React.createContext<IntlContextValue | null>(null);
const validatedMessageCatalogs = new WeakSet<object>();

function assertNoDottedMessageKeys(messages: Messages | undefined) {
  if (!messages || typeof messages !== "object") return;
  if (validatedMessageCatalogs.has(messages)) return;
  const dotted: string[] = [];
  const walk = (node: unknown, prefix: string) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const next = prefix ? `${prefix} > ${key}` : key;
      if (key.includes(".")) dotted.push(next);
      walk(value, next);
    }
  };
  walk(messages, "");
  if (dotted.length > 0) {
    throw new Error(
      `INVALID_KEY: Message keys can not contain a period: ${dotted.join(", ")}`
    );
  }
  validatedMessageCatalogs.add(messages);
}

function resolveMessageValue(
  messages: Messages,
  path: string
): string | undefined {
  const parts = path
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
  let current: unknown = messages;
  for (const part of parts) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

function formatMessage(template: string, locale: string, values: TranslationValues) {
  return values ? String(new IntlMessageFormat(template, locale).format(values)) : template;
}

// Like next-intl's translator: a key without a message reads back as its path, and `has` says whether one exists.
function createShimTranslator(
  messages: Messages | undefined,
  locale: string,
  namespace?: string
) {
  assertNoDottedMessageKeys(messages);
  const pathOf = (key: string) => (namespace ? `${namespace}.${key}` : key);
  const lookup = (key: string) =>
    messages ? resolveMessageValue(messages, pathOf(key)) : undefined;
  const translate = (key: string, values?: TranslationValues) => {
    const value = lookup(key);
    if (!value) return pathOf(key);
    return formatMessage(value, locale, values);
  };
  return Object.assign(translate, { has: (key: string) => Boolean(lookup(key)) });
}

export function NextIntlClientProvider({
  children,
  locale,
  messages,
}: {
  children: React.ReactNode;
  locale: string;
  messages: Messages;
}) {
  assertNoDottedMessageKeys(messages);
  return (
    <IntlContext.Provider value={{ locale, messages }}>
      {children}
    </IntlContext.Provider>
  );
}

export function useLocale() {
  const ctx = React.useContext(IntlContext);
  return ctx?.locale ?? "en";
}

export function useTranslations(namespace?: string) {
  const ctx = React.useContext(IntlContext);
  return createShimTranslator(ctx?.messages, ctx?.locale ?? "en", namespace);
}

export function createTranslator({
  locale = "en",
  namespace,
  messages,
}: {
  locale?: string;
  namespace?: string;
  messages: Messages;
}) {
  return createShimTranslator(messages, locale, namespace);
}

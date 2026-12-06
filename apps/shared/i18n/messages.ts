import type { AbstractIntlMessages } from "next-intl";
import { unwrapMessagesImport, type IntlMessages } from "@masarx/config";

export type MessagesImport =
  | AbstractIntlMessages
  | { default: AbstractIntlMessages };

export function unwrapMessages(messages: MessagesImport): AbstractIntlMessages {
  return unwrapMessagesImport(
    messages as IntlMessages | { default: IntlMessages }
  ) as AbstractIntlMessages;
}

type PlainObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is PlainObject =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function mergeIntlMessages(
  base: AbstractIntlMessages,
  overrides: AbstractIntlMessages
): AbstractIntlMessages {
  const output: PlainObject = { ...(base as PlainObject) };
  for (const [key, value] of Object.entries(overrides as PlainObject)) {
    const existing = output[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      output[key] = mergeIntlMessages(
        existing as AbstractIntlMessages,
        value as AbstractIntlMessages
      );
      continue;
    }
    output[key] = value;
  }
  return output as AbstractIntlMessages;
}


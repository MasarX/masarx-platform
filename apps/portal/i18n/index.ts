import { createLoadMessages, type SupportedLocale } from "../../shared/i18n/load-messages";
import { messages as ar } from "./ar";
import { messages as en } from "./en";

export type AppLocale = SupportedLocale;

/** Server side only: a client component that imports this file sends both languages to the browser. */
export const loadMessages = createLoadMessages({ en, ar });

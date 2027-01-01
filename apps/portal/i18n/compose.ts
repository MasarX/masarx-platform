import type { AbstractIntlMessages } from "next-intl";
import { resolveUiMessages } from "@masarx/config";
import type { SupportedLocale } from "../../shared/i18n/load-messages";
import { mergeIntlMessages, unwrapMessages, type MessagesImport } from "../../shared/i18n/messages";

export function mergeAreaMessages(shared: MessagesImport, area: MessagesImport): AbstractIntlMessages {
  return mergeIntlMessages(unwrapMessages(shared), unwrapMessages(area));
}

/** The shared text, the Portal's own, one file per area read as `portal.<area>`, and the sign-in form in the Portal's words. */
export function portalMessages(
  locale: SupportedLocale,
  app: unknown,
  areas: Record<string, unknown> & { signin: unknown }
): AbstractIntlMessages {
  const read = (messages: unknown) => unwrapMessages(messages as MessagesImport);
  const portal = Object.fromEntries(Object.entries(areas).map(([area, messages]) => [area, read(messages)]));
  return [
    read(app),
    { portal } as AbstractIntlMessages,
    { ui: { auth: { signIn: read(areas.signin) } } } as AbstractIntlMessages,
  ].reduce(mergeIntlMessages, resolveUiMessages(locale) as AbstractIntlMessages);
}

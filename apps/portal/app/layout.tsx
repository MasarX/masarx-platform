import path from "path";
import { fileURLToPath } from "url";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import {
  createAppContext,
  createAppMetadata,
  createRootLayout,
} from "../../shared/app-layout";
import { resolveAppBasePath } from "../../shared/app-base-path";
import { loadMessages } from "../i18n/index";
import { resolvePortalAppName } from "./_frame/app-name";
import { billingAccess } from "./billing/access";
import { PortalFrame } from "./_frame/portal-frame";
import { PortalGate } from "./_frame/gate";
import { PortalMessages } from "./_frame/messages";
import { readLocale } from "./_frame/read-locale";
import { PATH_HEADER, titleKey } from "./_frame/titles";
import "@masarx/ui/fonts";
import "./globals.css";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = { appKey: "portal", appBasePath: resolveAppBasePath(appDir), loadMessages, readLocale } as const;

/** Every page gets the title its menu item has. A page with a better one (a tracking number) exports its own. */
export async function generateMetadata(): Promise<Metadata> {
  const [metadata, { t, appName, locale }, requestHeaders, cookieStore] = await Promise.all([
    createAppMetadata(app),
    createAppContext(app),
    headers(),
    cookies(),
  ]);
  const signedIn = cookieStore.getAll().some(({ name }) => /^sb-.+-auth-token/.test(name));
  const title = t(`portal.frame.titles.${titleKey(requestHeaders.get(PATH_HEADER) ?? "", signedIn)}`);
  const brand = resolvePortalAppName({
    locale,
    configuredName: appName,
    localizedTitle: t("app.title"),
  });
  return { ...metadata, title: { default: `${title} · ${brand}`, template: `%s · ${brand}` } };
}

const RootLayout = createRootLayout({
  ...app,
  testIdPrefix: "portal",
  authMode: "optional",
  frame: async ({ context, children }) => {
    const billing = context.hasSession && !context.contextError ? await billingAccess(context) : undefined;
    return <PortalFrame context={context} billing={billing}>{children}</PortalFrame>;
  },
  gate: PortalGate,
  messagesProvider: PortalMessages,
});

export default RootLayout;

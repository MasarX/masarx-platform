import * as React from "react";
import { getNow, getTimeZone } from "next-intl/server";
import { ClientMessages } from "./messages-client";

/** Gives every client component the page's language, with the clock the server rendered with. */
export async function PortalMessages({ locale, children }: { locale: string; children: React.ReactNode }) {
  const [now, timeZone] = await Promise.all([getNow(), getTimeZone()]);
  return (
    <ClientMessages locale={locale} now={now} timeZone={timeZone}>
      {children}
    </ClientMessages>
  );
}

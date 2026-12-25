import { cookies } from "next/headers";
import { asLocale, LOCALE_COOKIE } from "./locale";

/** The language chosen on this device; null keeps the deployment's own. */
export const readLocale = async () =>
  asLocale((await cookies()).get(LOCALE_COOKIE)?.value);

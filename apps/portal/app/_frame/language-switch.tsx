"use client";

import { useLocale, useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { buttonClasses } from "../_kit";
import { LOCALE_COOKIE, type Locale } from "./locale";
import { reloadPage } from "./reload";

const YEAR = 60 * 60 * 24 * 365;

/** One tap to the other language, named in that language so its reader can find it. */
export function LanguageSwitch({ className }: { className?: string }) {
  const t = useTranslations("portal.frame.language");
  const next: Locale = useLocale().startsWith("ar") ? "en" : "ar";
  return (
    <button
      type="button"
      lang={next}
      className={cn(buttonClasses("quiet"), className)}
      data-testid="portal-language-switch"
      onClick={() => {
        const secure = window.location.protocol === "https:" ? "; secure" : "";
        document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=${YEAR}; samesite=lax${secure}`;
        // The server writes every word and the page direction, so the whole page loads again.
        reloadPage();
      }}
    >
      {t("other")}
    </button>
  );
}

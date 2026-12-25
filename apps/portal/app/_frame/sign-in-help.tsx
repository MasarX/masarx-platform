"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

export function SignInHelp() {
  const t = useTranslations("portal.signin");
  return (
    <Link
      href="/help"
      className="mx-auto mt-4 flex min-h-[44px] w-fit items-center rounded px-2 text-sm text-ui-muted underline underline-offset-4 hover:text-ui-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
    >
      {t("help")}
    </Link>
  );
}

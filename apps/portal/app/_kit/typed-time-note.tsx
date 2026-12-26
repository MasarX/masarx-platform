"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import { cn } from "../../../../packages/ui/src/utils";
import { timeZoneName } from "./format";
import { usePortal } from "./portal-context";

/** Typed times always mean the organization's zone. Says so to people who read times in another zone. */
export function TypedTimeNote({ className }: { className?: string }) {
  const { timeZone, displayTimeZone } = usePortal();
  const locale = useLocale();
  const t = useTranslations("portal.time");
  if (timeZone === displayTimeZone) return null;
  return (
    <p
      className={cn("text-[13px] text-ui-subtle", className)}
      data-testid="portal-typed-time-note"
    >
      {t("typed", { zone: timeZoneName(timeZone, locale) })}
    </p>
  );
}

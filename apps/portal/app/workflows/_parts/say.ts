"use client";

import * as React from "react";
import { useLocale } from "next-intl";
import { intlLocale } from "../../_kit/client";

/** Lists and clock times as people say them. Times are given in UTC, because a schedule keeps its own time zone. */
export function useSay() {
  const locale = intlLocale(useLocale());
  return React.useMemo(
    () => ({
      list: (items: string[], type: "conjunction" | "disjunction" = "conjunction") => new Intl.ListFormat(locale, { type }).format(items),
      utc: (time: number, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(time),
    }),
    [locale]
  );
}

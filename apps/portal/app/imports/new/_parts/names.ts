"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import type { UiReadColumn, UiReadResource } from "@masarx/api";

/** Column and table names in the person's language where there is one, else the server's own words. */
export function useNames() {
  const arabic = useLocale().startsWith("ar");
  const columns = useTranslations("ui.resourceDetail.fields");
  return React.useMemo(() => {
    const words = (key: string) => key.replace(/_/g, " ").trim();
    return {
      table: (resource: UiReadResource) =>
        (arabic && resource.label_ar?.trim()) ||
        resource.label?.trim() ||
        words(resource.key),
      column: (column: UiReadColumn) =>
        (arabic && column.label_ar?.trim()) ||
        (columns.has(column.key)
          ? columns(column.key)
          : column.label?.trim() || words(column.key)),
    };
  }, [arabic, columns]);
}

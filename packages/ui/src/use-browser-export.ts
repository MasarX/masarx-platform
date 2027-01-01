"use client";

import { confirmBrowserExport, type BrowserExportKind } from "@masarx/api";
import { useCallback } from "react";
import { useTranslations } from "next-intl";
import { useToast } from "./use-toast";

/** Only for files built locally. Server-generated downloads have their own audit events. */
export function useBrowserExport() {
  const t = useTranslations("ui.resourceTable.export");
  const { toast } = useToast();
  return useCallback(async (kind: BrowserExportKind) => {
    if (await confirmBrowserExport(kind)) return true;
    toast({ tone: "error", title: t("failed") });
    return false;
  }, [t, toast]);
}

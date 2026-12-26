"use client";

import { useQuery } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { usePortal } from "./portal-context";

/** One text value from the organization's settings, to fill in a form. Empty when it is not set or may not be read. */
export function useSettingText(category: string, key: string) {
  const { organization } = usePortal();
  const setting = useQuery({
    queryKey: ["portal-setting", organization?.id, category],
    queryFn: async () => {
      try {
        return await createUiClient().settingValue(category);
      } catch {
        return null;
      }
    },
  });
  const value = setting.data?.[key];
  return {
    value: typeof value === "string" ? value.trim() : "",
    isPending: setting.isPending,
  };
}

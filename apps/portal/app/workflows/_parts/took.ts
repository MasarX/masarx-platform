"use client";

import * as React from "react";
import { useTranslations } from "next-intl";

/** Whole seconds under a minute, then minutes, then hours. Null while it is still running. */
export function tookParts(from: unknown, to: unknown): { unit: "less" | "seconds" | "minutes" | "hours"; value: number; rest: number } | null {
  const start = Date.parse(String(from ?? ""));
  const end = Date.parse(String(to ?? ""));
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  const seconds = Math.round(Math.max(0, end - start) / 1000);
  if (seconds < 1) return { unit: "less", value: 0, rest: 0 };
  if (seconds < 60) return { unit: "seconds", value: seconds, rest: 0 };
  if (seconds < 3600) return { unit: "minutes", value: Math.floor(seconds / 60), rest: seconds % 60 };
  return { unit: "hours", value: Math.floor(seconds / 3600), rest: Math.floor((seconds % 3600) / 60) };
}

export function useTook() {
  const t = useTranslations("portal.runs.took");
  return React.useCallback(
    (from: unknown, to: unknown) => {
      const parts = tookParts(from, to);
      return parts ? t(parts.unit, { value: parts.value, rest: parts.rest }) : "";
    },
    [t]
  );
}

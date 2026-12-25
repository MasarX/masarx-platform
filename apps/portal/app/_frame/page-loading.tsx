"use client";

import { useTranslations } from "next-intl";

const block = "rounded-lg bg-ui-highlight motion-safe:animate-pulse";

/** The outline of a Portal page: title, tools, rows. */
export function PageLoading() {
  const t = useTranslations("portal.frame.states");
  return (
    <div role="status" aria-busy="true" className="flex flex-col gap-4" data-testid="portal-loading">
      <span className="sr-only">{t("loading")}</span>
      <div aria-hidden className={`${block} h-8 w-48`} />
      <div aria-hidden className="flex flex-col gap-3 rounded-2xl border border-ui-border bg-ui-surface p-4">
        <div className={`${block} h-9 w-full max-w-sm`} />
        {Array.from({ length: 8 }, (_, row) => (
          <div key={row} className={`${block} h-6 w-full`} />
        ))}
      </div>
    </div>
  );
}

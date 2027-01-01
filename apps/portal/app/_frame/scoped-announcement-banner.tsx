"use client";
import { useTranslations } from "next-intl";
import { createBrowserClient } from "@masarx/auth/browser";
import { useScopedAnnouncements } from "../../../shared/use-scoped-announcements";

export function ScopedAnnouncementBanner({ scopeKey, locale }: { scopeKey: string; locale: string }) {
  const t = useTranslations("portal.frame.announcements");
  const rtl = locale.startsWith("ar");
  const { rows, ack } = useScopedAnnouncements("portal", scopeKey, createBrowserClient);
  if (!rows?.length) return null;
  return (
    <div className="space-y-2 pb-3" dir={rtl ? "rtl" : "ltr"} data-testid="portal-announcement-banners">
      {rows.map((row) => (
        <section
          key={`${row.kind}-${row.id}`}
          className={`rounded-lg border bg-ui-paper px-3 py-2 text-sm break-words ${row.severity === "critical" ? "border-ui-danger" : row.severity === "warning" ? "border-ui-warning" : "border-ui-accent"}`}
          role="status"
        >
          <strong><bdi>{rtl ? row.title_ar : row.title_en}</bdi></strong>
          <details>
            <summary className="min-h-6 cursor-pointer text-ui-muted">{t("details")}</summary>
            <p className="whitespace-pre-line"><bdi>{rtl ? row.body_ar : row.body_en}</bdi></p>
            {row.requires_ack && (
              <button type="button" className="min-h-6 font-semibold text-ui-accent underline"
                disabled={ack.isPending} onClick={() => ack.mutate(row)}>
                {t("acknowledge")}
              </button>
            )}
            {ack.isError && ack.variables === row && <p role="alert">{t("failed")}</p>}
          </details>
        </section>
      ))}
    </div>
  );
}

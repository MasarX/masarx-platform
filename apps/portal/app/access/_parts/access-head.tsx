"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { PageHead } from "../../_kit";
import { usePortal } from "../../_kit/client";

const TABS = [
  { key: "mine", path: "/access" },
  { key: "roles", path: "/access-policy" },
  { key: "request", path: "/access-policy/request" },
] as const;

/** One Access page in three addresses: my access, who can do what, and a change request. */
export function AccessHead({
  current,
  sub,
}: {
  current: (typeof TABS)[number]["key"];
  sub?: React.ReactNode;
}) {
  const t = useTranslations("portal.settings.access");
  const { can, href } = usePortal();
  const tabs = TABS.filter(
    (tab) =>
      tab.key === current ||
      tab.key === "mine" ||
      (can("access_policy.read") &&
        (tab.key === "roles" || can("access_policy.request"))),
  );
  return (
    <>
      <PageHead title={t("title")} />
      {tabs.length > 1 ? (
        <nav
          aria-label={t("title")}
          className="flex gap-1 overflow-x-auto border-b border-ui-border"
        >
          {tabs.map((tab) => (
            <Link
              key={tab.key}
              href={href(tab.path)}
              data-testid={`portal-access-tab-${tab.key}`}
              aria-current={tab.key === current ? "page" : undefined}
              className={cn(
                "inline-flex min-h-[44px] items-center whitespace-nowrap border-b-2 px-3 font-medium no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                tab.key === current
                  ? "border-ui-accent text-ui-ink"
                  : "border-transparent text-ui-muted hover:text-ui-ink",
              )}
            >
              {t(`tabs.${tab.key}`)}
            </Link>
          ))}
        </nav>
      ) : null}
      {sub ? <p className="text-ui-muted">{sub}</p> : null}
    </>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { Blank, Card, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/client";

export const TEAM = "client_team.manage";
export const UPDATES = "client_updates.manage";
export const API_KEYS = "client_api_keys.manage";

const TABS = [
  { key: "mine", path: "/account", needs: null },
  { key: "team", path: "/account/team", needs: TEAM },
  { key: "updates", path: "/account/updates", needs: UPDATES },
  { key: "keys", path: "/account/keys", needs: API_KEYS },
] as const;
type Tab = (typeof TABS)[number]["key"];

/** One Account page in four addresses: my details, my team, the updates sent to my system and the keys it signs in with. */
export function AccountHead({
  current,
  actions,
}: {
  current: Tab;
  actions?: React.ReactNode;
}) {
  const t = useTranslations("portal.account");
  const { can, href } = usePortal();
  const tabs = TABS.filter(
    (tab) => tab.key === current || !tab.needs || can(tab.needs),
  );
  return (
    <>
      <PageHead title={t("title")} actions={actions} />
      {tabs.length > 1 ? (
        <nav
          aria-label={t("title")}
          className="flex gap-1 overflow-x-auto border-b border-ui-border"
        >
          {tabs.map((tab) => (
            <Link
              key={tab.key}
              href={href(tab.path)}
              data-testid={`portal-account-tab-${tab.key}`}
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
    </>
  );
}

export function AccountDenied({ current }: { current: Tab }) {
  const t = useTranslations("portal.account");
  return (
    <Screen data-testid={`portal-account-${current}-denied`}>
      <AccountHead current={current} />
      <Card>
        <Blank>{t("denied")}</Blank>
      </Card>
    </Screen>
  );
}

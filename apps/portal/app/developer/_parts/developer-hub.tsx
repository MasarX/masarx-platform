"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { ActionButton, Card, Chip, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/client";

type HubView = "overview" | "reference";
const CARDS = [
  "keys",
  "updates",
  "events",
  "delivery",
  "reference",
  "logs",
  "quotas",
  "rotation",
] as const;
const CARD_HREFS: Partial<Record<(typeof CARDS)[number], string>> = {
  keys: "/account/keys",
  updates: "/account/updates",
  events: "/account/updates",
  delivery: "/account/updates",
  logs: "/account/updates",
  quotas: "/account/keys",
  rotation: "/account/updates",
};

function DeveloperHub() {
  const t = useTranslations("portal.developer");
  const { can, href } = usePortal();
  const [view, setView] = React.useState<HubView>("overview");
  const [sandbox, setSandbox] = React.useState(true);
  const canKeys = can("client_api_keys.manage");
  const canUpdates = can("client_updates.manage");
  const canRead = canKeys || canUpdates;
  if (!canRead) {
    return (
      <Screen data-testid="portal-developer-denied">
        <PageHead title={t("title")} />
        <Card>
          <p role="status">{t("denied")}</p>
        </Card>
      </Screen>
    );
  }
  return (
    <Screen data-testid="portal-developer-hub">
      <PageHead
        title={t("title")}
        actions={
          <ActionButton
            kind="main"
            onClick={() => setSandbox((current) => !current)}
          >
            {sandbox ? t("sandbox") : t("live")}
          </ActionButton>
        }
      />
      <p className="text-ui-muted">{t("subtitle")}</p>
      <nav
        aria-label={t("navigation")}
        className="flex gap-1 overflow-x-auto border-b border-ui-border"
      >
        {(["overview", "reference"] as HubView[]).map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setView(item)}
            aria-current={view === item ? "page" : undefined}
            className={cn(
              "min-h-[44px] whitespace-nowrap border-b-2 px-3 font-medium",
              view === item
                ? "border-ui-accent text-ui-ink"
                : "border-transparent text-ui-muted",
            )}
          >
            {item === "overview" ? t("title") : t("reference.title")}
          </button>
        ))}
      </nav>
      <p className="mt-3 text-sm text-ui-muted" role="status">
        {t("sandboxHint")}
      </p>
      {view === "reference" ? (
        <Reference t={t} sandbox={sandbox} />
      ) : (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {CARDS.map((key) => {
            const allowed =
              key === "keys"
                ? canKeys
                : ["updates", "events", "delivery", "rotation"].includes(key)
                  ? canUpdates
                  : canRead;
            const hrefValue = CARD_HREFS[key]
              ? href(CARD_HREFS[key] as string)
              : null;
            return (
              <Card key={key} data-testid={`portal-developer-card-${key}`}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="font-semibold text-ui-ink">
                      {t(`cards.${key}.title`)}
                    </h2>
                    <p className="mt-1 text-sm text-ui-muted">
                      {t(`cards.${key}.description`)}
                    </p>
                  </div>
                  <Chip tone={allowed ? "success" : "neutral"}>
                    {allowed ? t("available") : t("restricted")}
                  </Chip>
                </div>
                {allowed && hrefValue ? (
                  <Link
                    href={hrefValue}
                    className="mt-3 inline-flex min-h-[44px] items-center rounded-lg px-3 font-medium text-ui-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
                  >
                    {t("open")}
                  </Link>
                ) : allowed && key === "reference" ? (
                  <ActionButton
                    className="mt-3"
                    onClick={() => setView("reference")}
                  >
                    {t("open")}
                  </ActionButton>
                ) : null}
              </Card>
            );
          })}
        </div>
      )}
    </Screen>
  );
}

function Reference({
  t,
  sandbox,
}: {
  t: ReturnType<typeof useTranslations>;
  sandbox: boolean;
}) {
  const [operation, setOperation] = React.useState("create");
  const configuredHost =
    process.env.NEXT_PUBLIC_API_GATEWAY_URL?.trim() ||
    "/functions/v1/api-gateway";
  const sandboxHost =
    process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL?.trim() || configuredHost;
  const host = sandbox ? sandboxHost : configuredHost;
  const path =
    operation === "create"
      ? "/api/v1/shipments"
      : "/api/v1/shipments/{reference}";
  return (
    <Card className="mt-4" data-testid="portal-developer-reference">
      <h2 className="font-semibold text-ui-ink">{t("reference.title")}</h2>
      <label className="mt-3 block text-sm font-medium text-ui-ink">
        <span>{t("reference.operation")}</span>
        <select
          className="mt-1 block min-h-[44px] w-full rounded-lg border border-ui-border bg-ui-paper px-3"
          value={operation}
          onChange={(event) => setOperation(event.target.value)}
        >
          <option value="create">{t("reference.create")}</option>
          <option value="read">{t("reference.read")}</option>
        </select>
      </label>
      <pre
        dir="ltr"
        className="mt-3 overflow-auto rounded-lg bg-ui-ink p-3 text-sm text-ui-paper"
      >{t("reference.curl", {
        method: operation === "create" ? "POST" : "GET",
        host,
        path,
      })}</pre>
      <p className="mt-2 text-sm text-ui-muted">{t("reference.safe")}</p>
    </Card>
  );
}

export { DeveloperHub };

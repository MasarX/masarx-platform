"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { DeveloperReference } from "../../../../shared/developer-reference";
import {
  ActionButton,
  ActionLink,
  Card,
  Chip,
  PageHead,
  Screen,
  fieldClasses,
} from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { hubCapabilities } from "../access";

function RequestLog() {
  const t = useTranslations("portal.developer");
  const { userId, organization, scopeId, scopeType } = usePortal();
  const format = useFormat();
  const log = useQuery({
    queryKey: [
      "developer-requests",
      userId,
      organization?.id,
      scopeType,
      scopeId,
    ],
    queryFn: () =>
      createUiClient().rpc<{ created_at: string; shipment_id: string }[]>(
        "client_shipment_requests_v1",
      ),
    retry: false,
  });
  if (log.isError)
    return (
      <p role="alert">
        {t("error")}{" "}
        <ActionButton onClick={() => void log.refetch()}>
          {t("retry")}
        </ActionButton>
      </p>
    );
  if (!log.data) return <p role="status">{t("loading")}</p>;
  return log.data.length ? (
    <ul className="divide-y divide-ui-border">
      {log.data.map((row) => (
        <li className="flex flex-wrap gap-2 py-2" key={row.shipment_id}>
          <bdi>{format.dateTime(row.created_at)}</bdi>
          <bdi className="break-all">{row.shipment_id}</bdi>
        </li>
      ))}
    </ul>
  ) : (
    <p role="status">{t("empty")}</p>
  );
}

export function DeveloperDenied() {
  const t = useTranslations("portal.developer");
  return (
    <Screen data-testid="portal-developer-denied">
      <PageHead title={t("title")} />
      <p role="status">{t("denied")}</p>
    </Screen>
  );
}

export function DeveloperHub() {
  const t = useTranslations("portal.developer");
  const { can, href } = usePortal();
  const [view, setView] = useState<"reference" | "logs" | null>(null);
  const [keys, updates, integrations] = hubCapabilities.map(can);
  if (!keys && !updates && !integrations) return <DeveloperDenied />;
  const links = [
    ["onboarding", integrations, "/developer/onboarding"],
    ["keys", keys, "/account/keys"],
    ["quotas", keys, "/account/keys"],
    ["logs", keys],
    ["reference", keys],
    ["webhooks", updates, "/account/updates"],
    ["events", updates, "/account/updates#updates-mode"],
    ["delivery", updates, "/account/updates#updates-deliveries"],
    ["rotation", updates, "/account/updates#updates-signing"],
  ] as const;
  return (
    <Screen data-testid="portal-developer-hub">
      <PageHead title={t("title")} />
      {keys && view ? (
        <>
          <ActionButton onClick={() => setView(null)}>
            {t("overview")}
          </ActionButton>
          <Card
            title={t(`cards.${view}`)}
            className="grid min-w-0 gap-3"
            data-testid={`portal-developer-${view}`}
          >
            {view === "logs" ? (
              <RequestLog />
            ) : (
              <DeveloperReference
                live={process.env.NEXT_PUBLIC_API_GATEWAY_URL}
                sandbox={process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL}
                t={(key) => t(`reference.${key}`)}
                fieldClass={fieldClasses}
                codeClass="overflow-auto rounded-lg bg-ui-ink p-3 text-sm text-ui-paper"
              />
            )}
          </Card>
        </>
      ) : (
        <Card>
          <nav className="divide-y divide-ui-border" aria-label={t("overview")}>
            {links.map(([id, allowed, path]) => {
              const title = t(`cards.${id}`);
              return (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                  key={id}
                  data-testid={`portal-developer-card-${id}`}
                >
                  {!allowed ? (
                    <span>{title}</span>
                  ) : path ? (
                    <ActionLink href={href(path)} kind="line">
                      {title}
                    </ActionLink>
                  ) : (
                    <ActionButton onClick={() => setView(id)}>
                      {title}
                    </ActionButton>
                  )}
                  <Chip tone={allowed ? "success" : "neutral"}>
                    {allowed ? t("available") : t("restricted")}
                  </Chip>
                </div>
              );
            })}
          </nav>
        </Card>
      )}
    </Screen>
  );
}

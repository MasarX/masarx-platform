"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { ActionButton, ActionLink, Blank, Card, Chip, PageHead, Screen, Split } from "../../../_kit";
import { useFormat, usePortal } from "../../../_kit/client";
import { ChangeReview, useChangeWords } from "./change-review";
import { readChange } from "./change-request";

/** One request on its own address, for links from messages and reviews. */
export function ChangeDetail({ id, path, testIdPrefix }: { id: string; path: string; testIdPrefix: string }) {
  const t = useTranslations("portal.changes");
  const kit = useTranslations("portal.kit");
  const words = useChangeWords();
  const { can, href } = usePortal();
  const detail = useQuery({
    queryKey: ["change-request", id],
    queryFn: () => createUiClient().getResource("customer_shipment_changes", id),
    enabled: can("shipments.read"),
  });
  const change = detail.data ? readChange(detail.data) : null;
  const outcome = change ? words.outcome(change.outcome) : null;
  const back = { href: href(path), label: t("title") };

  return (
    <Screen data-testid={`${testIdPrefix}-ready`}>
      <PageHead title={change?.tracking ? <bdi>{change.tracking}</bdi> : t("title")} status={outcome ? <Chip tone={outcome.tone}>{outcome.label}</Chip> : null} back={back} />
      {change ? (
        <Split
          main={<Card><ChangeReview key={change.id} change={change} wide testIdPrefix={testIdPrefix} /></Card>}
          side={can("support.read") ? <History id={id} /> : null}
        />
      ) : (
        <Card>
          {!can("shipments.read") ? (
            <Blank>{t("denied")}</Blank>
          ) : detail.isPending ? (
            <div role="status" aria-label={kit("list.loading")} className="h-40 rounded-lg bg-ui-highlight motion-safe:animate-pulse" />
          ) : detail.error ? (
            <Blank action={<ActionButton icon="refresh" onClick={() => void detail.refetch()}>{kit("list.retry")}</ActionButton>}>
              <p role="alert">{formatUiError(detail.error, t("loadFailed"))}</p>
            </Blank>
          ) : (
            <Blank action={<ActionLink href={back.href}>{t("toList")}</ActionLink>}>{t("notFound")}</Blank>
          )}
        </Card>
      )}
    </Screen>
  );
}

function History({ id }: { id: string }) {
  const t = useTranslations("portal.changes.history");
  const kit = useTranslations("portal.kit");
  const format = useFormat();
  const filter = { type: "group", op: "and", rules: [{ type: "rule", key: "support_case_id", op: "eq", value: id }] };
  const history = useQuery({
    queryKey: ["change-request", id, "history"],
    queryFn: async () => {
      const ui = createUiClient();
      const [messages, events] = await Promise.all([
        ui.listResource("support_messages", filter, 25),
        ui.listResource("support_case_events", filter, 50),
      ]);
      return [
        ...(messages.items ?? []).map((item) => ({ id: String(item.id), at: String(item.created_at), title: t(item.direction === "outbound" ? "sent" : "received"), body: String(item.body ?? "") })),
        ...(events.items ?? []).map((item) => {
          const type = String(item.event_type ?? "");
          return { id: String(item.id), at: String(item.created_at), title: t.has(`events.${type}`) ? t(`events.${type}`) : type.replace(/_/g, " "), body: "" };
        }),
      ].sort((a, b) => b.at.localeCompare(a.at));
    },
  });

  return (
    <Card title={t("title")}>
      {history.isPending ? (
        <div role="status" aria-label={kit("list.loading")} className="h-16 rounded-lg bg-ui-highlight motion-safe:animate-pulse" />
      ) : history.error ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert">{formatUiError(history.error, t("failed"))}</p>
          <ActionButton size="sm" icon="refresh" onClick={() => void history.refetch()}>{kit("list.retry")}</ActionButton>
        </div>
      ) : history.data.length ? (
        <ol className="flex flex-col gap-3">
          {history.data.map((entry) => (
            <li key={entry.id}>
              <div className="font-medium">{entry.title}</div>
              {entry.body ? <p className="break-words"><bdi>{entry.body}</bdi></p> : null}
              <time dateTime={entry.at} className="text-[13px] text-ui-subtle">{format.dateTime(entry.at)}</time>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-ui-muted">{t("empty")}</p>
      )}
    </Card>
  );
}

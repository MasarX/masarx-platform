"use client";

import { useTranslations } from "next-intl";
import {
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  Notice,
  PageHead,
  Screen,
  type Tone,
} from "../../../_kit";
import {
  useFormat,
  usePortal,
  Workbench,
  type Row,
} from "../../../_kit/client";
import { record, text } from "../../_parts/resource-spec";

const TONES: Record<string, Tone> = {
  pending: "neutral",
  shortfall: "danger",
  collected: "info",
  remitted: "success",
};

/** Cash the driver collects on delivery: what was due, what came in, and what does not match. */
export function CashList() {
  const t = useTranslations("portal.cash");
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  if (!can("cod.read")) {
    return (
      <Screen data-testid="portal-resource-blocked">
        <PageHead title={t("title")} />
        <Card>
          <Blank>{t("denied")}</Blank>
        </Card>
      </Screen>
    );
  }

  const amounts = (row: Row) => record(row.metadata);
  const money = (key: string) => (row: Row) =>
    format.money(amounts(row)[key], row.currency);
  const name = (row: Row) => text(amounts(row).tracking) || t("noNumber");
  const status = (row: Row) => {
    const key = text(amounts(row).status);
    return {
      label: t.has(`status.${key}`)
        ? t(`status.${key}`)
        : key.replace(/_/g, " "),
      tone: TONES[key] ?? ("neutral" as Tone),
    };
  };
  // A client or a sender cannot read payouts, so for them the server always answers 0; a 0 here would be untrue.
  const payouts = scopeType !== "client" && scopeType !== "sender";
  const columns = [
    { key: "tracking", label: t("columns.tracking"), mono: true, value: name },
    {
      key: "status",
      label: t("columns.status"),
      value: (row: Row) => status(row).label,
      cell: (row: Row) => (
        <Chip tone={status(row).tone}>{status(row).label}</Chip>
      ),
    },
    {
      key: "expected",
      label: t("columns.expected"),
      mono: true,
      align: "end" as const,
      value: money("expected"),
    },
    {
      key: "collected",
      label: t("columns.collected"),
      mono: true,
      align: "end" as const,
      value: money("collected"),
    },
    {
      key: "difference",
      label: t("columns.difference"),
      mono: true,
      align: "end" as const,
      value: money("discrepancy"),
    },
    ...(payouts
      ? [
          {
            key: "remitted",
            label: t("columns.remitted"),
            mono: true,
            align: "end" as const,
            value: money("remitted"),
          },
        ]
      : []),
    {
      key: "collected_at",
      label: t("columns.collectedAt"),
      value: (row: Row) => format.dateTime(row.collected_at),
    },
  ];
  return (
    <Screen data-testid="portal-cash-ready">
      <PageHead title={t("title")} />
      <Workbench
        id="cash"
        label={t("title")}
        source={{ resource: "cod_entries", pageSearch: t("search") }}
        rowId={(row) => text(row.id)}
        title={name}
        status={status}
        sub={money("expected")}
        subEnd={(row) => format.dateTime(row.collected_at)}
        alert={(row) => row.needs_reconciliation === true}
        views={[
          { key: "all", label: t("views.all") },
          {
            key: "check",
            label: t("views.check"),
            filters: { needs_reconciliation: "true" },
          },
        ]}
        columns={columns}
        bulk={[]}
        panel={(row) => (
          <>
            {row.needs_reconciliation === true ? (
              <Notice tone="warning">{t("check")}</Notice>
            ) : null}
            <Facts
              items={columns
                .slice(2)
                .flatMap(({ label, value, mono }) =>
                  value(row) ? [{ label, value: value(row), mono }] : [],
                )}
            />
            {text(row.shipment_id) && can("shipments.read") ? (
              <ActionLink
                size="sm"
                icon="package"
                href={href(
                  `/resources/shipments?id=${encodeURIComponent(text(row.shipment_id))}`,
                )}
              >
                {t("openShipment")}
              </ActionLink>
            ) : null}
          </>
        )}
        empty={t("empty")}
        testId="portal-cash-table"
      />
    </Screen>
  );
}

"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Notice,
  PageHead,
  Pulse,
  Screen,
} from "../../_kit";
import { useFormat, usePortal, type Row } from "../../_kit/client";
import { LinkTabs } from "../../resources/_parts/link-tabs";
import { moneyViews, type MoneyView } from "./access";

export function MoneyDenied() {
  const t = useTranslations("portal.money");
  return (
    <Screen data-testid="portal-money-denied">
      <PageHead title={t("title")} />
      <Card>
        <Blank>{t("denied")}</Blank>
      </Card>
    </Screen>
  );
}

/** Title, tabs and totals shared by the three money lists. */
export function MoneyFrame({
  view,
  cut,
  totals,
  children,
}: {
  view: MoneyView;
  cut?: boolean;
  totals?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useTranslations("portal.money");
  const { can, href, scopeType } = usePortal();
  const views = moneyViews(scopeType, can);
  if (!views.includes(view)) return <MoneyDenied />;
  return (
    <Screen data-testid={`portal-money-${view}-ready`}>
      <PageHead title={t("title")} />
      <LinkTabs
        label={t("title")}
        tabs={views.map((key) => ({
          href: href(`/money/${key}`),
          label: t(`tabs.${key}`),
          active: key === view,
        }))}
      />
      {totals}
      {cut ? <Notice icon="filter">{t("cut")}</Notice> : null}
      {children}
    </Screen>
  );
}

/** A few amounts, one line per currency, worked out by the server over everything and not only the rows on screen. */
export function Totals({
  rows,
  items,
}: {
  rows: Row[];
  items: { key: string; label: string; danger?: boolean }[];
}) {
  const format = useFormat();
  if (!rows.length) return null;
  return (
    <dl
      className="grid gap-px overflow-hidden rounded-2xl border border-ui-border bg-ui-border sm:grid-flow-col sm:auto-cols-fr"
      data-testid="portal-money-totals"
    >
      {items.map((item) => (
        <div key={item.key} className="bg-ui-surface p-4">
          <dt className="text-[13px] text-ui-muted">{item.label}</dt>
          {rows.map((row) => (
            <dd
              key={String(row.currency)}
              className={`mt-1 font-mono text-lg font-semibold tabular-nums ${item.danger && Number(row[item.key]) > 0 ? "text-ui-danger" : ""}`}
            >
              <bdi>{format.money(row[item.key], row.currency)}</bdi>
            </dd>
          ))}
        </div>
      ))}
    </dl>
  );
}

/** One document on its own page: loading, missing and failed look the same for a statement and an invoice. */
export function MoneyRecord({
  view,
  title,
  query,
  children,
}: {
  view: "payouts" | "invoices";
  title: (row: Row) => { name: string; status: React.ReactNode };
  query: {
    data?: Row | null;
    isPending: boolean;
    isError: boolean;
    refetch: () => unknown;
  };
  children: (row: Row) => React.ReactNode;
}) {
  const t = useTranslations("portal.money");
  const { can, href, scopeType } = usePortal();
  if (!moneyViews(scopeType, can).includes(view)) return <MoneyDenied />;
  const back = { href: href(`/money/${view}`), label: t(`tabs.${view}`) };
  if (query.data) {
    const head = title(query.data);
    return (
      <Screen
        narrow
        data-testid={`portal-money-${view}-record`}
        className="print:max-w-none"
      >
        <PageHead
          title={<bdi>{head.name}</bdi>}
          status={head.status}
          back={back}
          actions={
            <ActionButton
              icon="print"
              className="print:hidden"
              onClick={() => window.print()}
              data-testid="portal-money-print"
            >
              {t("print")}
            </ActionButton>
          }
        />
        {children(query.data)}
      </Screen>
    );
  }
  return (
    <Screen narrow>
      <PageHead title={t(`${view}.one`)} back={back} />
      <Card>
        {query.isPending ? (
          <div
            role="status"
            aria-label={t("loading")}
            className="space-y-5 py-2"
          >
            {[40, 75, 60].map((width) => (
              <Pulse
                key={width}
                className="h-3"
                style={{ width: `${width}%` }}
              />
            ))}
          </div>
        ) : query.isError ? (
          <Blank
            action={
              <ActionButton icon="refresh" onClick={() => void query.refetch()}>
                {t("retry")}
              </ActionButton>
            }
          >
            <p role="alert">{t("failed")}</p>
          </Blank>
        ) : (
          <Blank
            action={<ActionLink href={back.href}>{back.label}</ActionLink>}
          >
            {t("notFound")}
          </Blank>
        )}
      </Card>
    </Screen>
  );
}

"use client";

import { useTranslations } from "next-intl";
import {
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  PageHead,
  Screen,
  Technical,
} from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";
import { str } from "./records";
import { useNames, useWords } from "./words";

const OneLine = ({ children }: { children: React.ReactNode }) => (
  <span className="block max-w-60 truncate">{children}</span>
);

const WAITING = ["pending_acceptance", "ready"];
const MOVING = ["materialized", "in_execution", "executing"];
const DONE = ["completed", "settled"];
const STATUSES = [...WAITING, ...MOVING, ...DONE, "disputed", "cancelled"];

export function WorkPackageList() {
  const t = useTranslations("portal.marketplace");
  const { can, href, organization } = usePortal();
  const format = useFormat();
  const words = useWords();
  const requests = useNames("marketplace_requests");
  const partners = useNames("marketplace_participants");
  const status = (row: Row) => words.status("work", row.status);
  // The list carries no name of its own; work is known by the request it came from.
  const title = (row: Row) =>
    requests.name(row.request_id) ||
    (requests.loading(row.request_id)
      ? "…"
      : t("work.unnamed", { date: format.date(row.created_at) }));
  const requester = (row: Row) => partners.name(row.requester_organization_id);
  const supplier = (row: Row) => partners.name(row.supplier_organization_id);
  const other = (row: Row) =>
    str(row.supplier_organization_id) === organization?.id
      ? requester(row)
      : supplier(row);

  if (!can("marketplace_work_packages.read")) {
    return (
      <Screen>
        <PageHead title={t("work.title")} />
        <Card>
          <Blank>{t("notAllowed")}</Blank>
        </Card>
      </Screen>
    );
  }
  return (
    <Screen data-testid="portal-marketplace-work-packages-ready">
      <PageHead title={t("work.title")} />
      <Workbench
        id="marketplace-work-packages"
        label={t("work.title")}
        testId="portal-marketplace-work-packages-table"
        source={{
          resource: "marketplace_work_packages",
          sort: { key: "created_at", direction: "desc" },
        }}
        onRows={(rows) => {
          requests.load(rows.map((row) => row.request_id));
          partners.load(
            rows.flatMap((row) => [
              row.requester_organization_id,
              row.supplier_organization_id,
            ]),
          );
        }}
        rowId={(row) => str(row.id)}
        title={title}
        status={status}
        sub={other}
        subEnd={(row) =>
          format.day(row.completed_at || row.materialized_at || row.created_at)
        }
        alert={(row) => row.status === "disputed"}
        views={[
          { key: "all", label: t("work.views.all") },
          {
            key: "waiting",
            label: t("work.views.waiting"),
            filters: { status: WAITING },
          },
          {
            key: "moving",
            label: t("work.views.moving"),
            filters: { status: MOVING },
          },
          {
            key: "done",
            label: t("work.views.done"),
            filters: { status: DONE },
          },
          {
            key: "disputed",
            label: t("work.views.disputed"),
            filters: { status: "disputed" },
          },
        ]}
        filters={[
          {
            key: "status",
            label: t("columns.status"),
            options: STATUSES.map((value) => ({
              value,
              label: words.status("work", value).label,
            })),
          },
        ]}
        groups={["status"]}
        columns={[
          {
            key: "request_id",
            label: t("columns.workPackage"),
            value: title,
            cell: (row) => (
              <span className="block max-w-72 truncate">{title(row)}</span>
            ),
          },
          {
            key: "supplier_organization_id",
            label: t("columns.partner"),
            value: supplier,
            cell: (row) => <OneLine>{supplier(row)}</OneLine>,
          },
          {
            key: "requester_organization_id",
            label: t("columns.from"),
            value: requester,
            hidden: true,
          },
          {
            key: "status",
            label: t("columns.status"),
            sortable: true,
            value: (row) => status(row).label,
            cell: (row) => (
              <Chip tone={status(row).tone}>{status(row).label}</Chip>
            ),
          },
          {
            key: "created_at",
            label: t("columns.created"),
            sortable: true,
            value: (row) => format.dateTime(row.created_at),
            cell: (row) => <OneLine>{format.dateTime(row.created_at)}</OneLine>,
          },
          {
            key: "materialized_at",
            label: t("columns.started"),
            sortable: true,
            value: (row) => format.dateTime(row.materialized_at),
            cell: (row) => (
              <OneLine>{format.dateTime(row.materialized_at)}</OneLine>
            ),
          },
          {
            key: "completed_at",
            label: t("columns.finished"),
            sortable: true,
            value: (row) => format.dateTime(row.completed_at),
            cell: (row) => (
              <OneLine>{format.dateTime(row.completed_at)}</OneLine>
            ),
          },
        ]}
        panel={(row) => (
          <>
            <div className="flex flex-wrap gap-2">
              {str(row.contract_id) && can("marketplace_contracts.read") ? (
                <ActionLink
                  href={href(`/marketplace/contracts/${str(row.contract_id)}`)}
                >
                  {t("openContract")}
                </ActionLink>
              ) : null}
              {str(row.request_id) && can("marketplace_requests.read") ? (
                <ActionLink
                  kind="quiet"
                  href={href(`/marketplace/requests/${str(row.request_id)}`)}
                >
                  {t("requests.open")}
                </ActionLink>
              ) : null}
            </div>
            <Facts
              items={[
                { label: t("columns.partner"), value: supplier(row) },
                { label: t("columns.from"), value: requester(row) },
                {
                  label: t("columns.created"),
                  value: format.dateTime(row.created_at),
                },
                {
                  label: t("columns.started"),
                  value: format.dateTime(row.materialized_at),
                },
                {
                  label: t("columns.finished"),
                  value: format.dateTime(row.completed_at),
                },
                {
                  label: t("work.cancelled"),
                  value: format.dateTime(row.cancelled_at),
                },
              ].filter((item) => item.value)}
            />
            <Technical label={t("technical")}>
              <Facts
                items={[{ label: "ID", value: str(row.id), mono: true }]}
              />
            </Technical>
          </>
        )}
        empty={t("work.empty")}
      />
    </Screen>
  );
}

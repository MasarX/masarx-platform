"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts, Notice, PageHead, Screen } from "../../../_kit";
import { useFormat, usePortal, Workbench } from "../../../_kit/client";
import { NoAccess, useStatus } from "../../_partner/shared";
import { LIST_CAP, useContractDirectory, type ContractRow } from "../../_partner/queries";
import { text } from "../../_partner/records";

const FINISHED = ["completed", "settled", "rejected", "cancelled", "terminated"];

export function ContractList() {
  const t = useTranslations("portal.contracts");
  const { can, href } = usePortal();
  const format = useFormat();
  const statusOf = useStatus();
  const allowed = can("marketplace_contracts.read");
  const contracts = useContractDirectory(allowed);
  const rows = contracts.data?.rows ?? [];
  const status = (row: ContractRow) => (row.disputed ? { label: t("status.disputed"), tone: "danger" as const } : statusOf(row.status));
  const name = (row: ContractRow) => row.name || t("untitled", { date: format.date(row.created_at) });
  const detail = (row: ContractRow) => href(`/marketplace/contracts/${text(row.id)}`);
  const statuses = [...new Set(rows.map((row) => text(row.status)))].filter(Boolean);

  return (
    <Screen data-testid="portal-marketplace-contracts-ready">
      <PageHead title={t("title")} />
      {!allowed ? (
        <NoAccess>{t("noAccess")}</NoAccess>
      ) : (
        <>
          {contracts.data?.capped ? <Notice tone="info">{t("capped", { count: LIST_CAP })}</Notice> : null}
          <Workbench<ContractRow>
            id="marketplace-contracts"
            label={t("title")}
            source={{ rows, loading: contracts.isPending, error: contracts.error, onRetry: () => void contracts.refetch() }}
            rowId={(row) => text(row.id)}
            title={name}
            status={status}
            sub={(row) => row.company}
            subEnd={(row) => format.date(row.created_at)}
            alert={(row) => row.disputed}
            views={[
              { key: "all", label: t("views.all") },
              { key: "waiting", label: t("views.waiting"), match: (row) => row.status === "pending_acceptance" },
              { key: "active", label: t("views.active"), match: (row) => row.status !== "pending_acceptance" && !FINISHED.includes(text(row.status)) },
              ...(contracts.data?.disputesKnown ? [{ key: "disputed", label: t("views.disputed"), match: (row: ContractRow) => row.disputed }] : []),
              { key: "finished", label: t("views.finished"), match: (row) => FINISHED.includes(text(row.status)) },
            ]}
            filters={statuses.length > 1 ? [{ key: "status", label: t("columns.status"), options: statuses.map((value) => ({ value, label: statusOf(value).label })) }] : []}
            groups={["status", "company"]}
            columns={[
              { key: "name", label: t("columns.contract"), sortable: true, value: name },
              { key: "company", label: t("columns.company"), sortable: true },
              {
                key: "status",
                label: t("columns.status"),
                sortable: true,
                value: (row) => status(row).label,
                cell: (row) => <Chip tone={status(row).tone}>{status(row).label}</Chip>,
              },
              { key: "activated_at", label: t("columns.started"), sortable: true, value: (row) => text(row.activated_at), cell: (row) => format.date(row.activated_at) },
              { key: "completed_at", label: t("columns.finished"), sortable: true, value: (row) => text(row.completed_at), cell: (row) => format.date(row.completed_at) },
              { key: "created_at", label: t("columns.awarded"), sortable: true, hidden: true, value: (row) => text(row.created_at), cell: (row) => format.date(row.created_at) },
            ]}
            href={detail}
            panel={(row) => (
              <>
                <Facts
                  items={[
                    { label: t("columns.company"), value: row.company },
                    { label: t("columns.awarded"), value: format.date(row.created_at) },
                    { label: t("columns.started"), value: format.date(row.activated_at) },
                    { label: t("columns.finished"), value: format.date(row.completed_at) },
                  ].filter((item) => item.value)}
                />
                <ActionLink href={detail(row)}>{t("open")}</ActionLink>
              </>
            )}
            empty={t("empty")}
            testId="portal-marketplace-contracts-table"
          />
        </>
      )}
    </Screen>
  );
}

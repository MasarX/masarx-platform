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
import { rec, str } from "./records";
import { isolate, joinFacts } from "../_partner/records";
import { useWords } from "./words";

const STATUSES = ["approved", "pending", "suspended", "rejected"];

export function NetworkList() {
  const t = useTranslations("portal.marketplace");
  const { can, href, organization } = usePortal();
  const format = useFormat();
  const words = useWords();
  const own = (row: Row) =>
    Boolean(organization?.id) && row.organization_id === organization?.id;
  const name = (row: Row) => {
    const shown = str(row.display_name) || str(row.name);
    return own(row) ? t("network.own", { name: isolate(shown) }) : shown;
  };
  const status = (row: Row) => words.status("partner", row.status);
  const cities = (row: Row) => words.value(rec(row.profile).operating_cities);
  const fleet = (row: Row) => format.number(rec(row.profile).fleet_size);
  const score = (row: Row) =>
    Number(row.rating_count) > 0 ? format.number(row.rating_overall) : "";

  if (!can("marketplace_participants.read")) {
    return (
      <Screen>
        <PageHead title={t("network.title")} />
        <Card>
          <Blank>{t("notAllowed")}</Blank>
        </Card>
      </Screen>
    );
  }
  return (
    <Screen data-testid="portal-marketplace-network-ready">
      <PageHead title={t("network.title")} />
      <Workbench
        id="marketplace-network"
        label={t("network.title")}
        testId="portal-marketplace-network-table"
        source={{
          resource: "marketplace_participants",
          searchKeys: ["display_name", "legal_name"],
          sort: { key: "display_name", direction: "asc" },
        }}
        rowId={(row) => str(row.id)}
        title={name}
        status={status}
        sub={(row) =>
          joinFacts(words.partnerType(row.participant_type_key), cities(row))
        }
        subEnd={(row) =>
          score(row)
            ? t("network.points", { count: Number(row.rating_overall) })
            : ""
        }
        alert={(row) => row.status === "suspended"}
        views={[
          { key: "all", label: t("network.views.all") },
          {
            key: "active",
            label: t("network.views.active"),
            filters: { status: "approved" },
          },
          {
            key: "review",
            label: t("network.views.review"),
            filters: { status: "pending" },
          },
          {
            key: "suspended",
            label: t("network.views.suspended"),
            filters: { status: "suspended" },
          },
        ]}
        filters={[
          {
            key: "participant_type_key",
            label: t("columns.type"),
            options: ["provider_tenant", "freelancer_driver"].map((value) => ({
              value,
              label: words.partnerType(value),
            })),
          },
          {
            key: "status",
            label: t("columns.status"),
            options: STATUSES.map((value) => ({
              value,
              label: words.status("partner", value).label,
            })),
          },
        ]}
        groups={["participant_type_key", "status"]}
        columns={[
          {
            key: "display_name",
            label: t("columns.partner"),
            sortable: true,
            value: name,
          },
          {
            key: "participant_type_key",
            label: t("columns.type"),
            sortable: true,
            value: (row) => words.partnerType(row.participant_type_key),
          },
          { key: "cities", label: t("columns.cities"), value: cities },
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
            key: "fleet",
            label: t("columns.fleet"),
            mono: true,
            align: "end",
            value: fleet,
          },
          {
            key: "rating_overall",
            label: t("columns.score"),
            sortable: true,
            mono: true,
            align: "end",
            value: score,
          },
          {
            key: "last_verified_at",
            label: t("columns.verified"),
            sortable: true,
            hidden: true,
            value: (row) => format.date(row.last_verified_at),
          },
          {
            key: "created_at",
            label: t("columns.joined"),
            sortable: true,
            hidden: true,
            value: (row) => format.date(row.created_at),
          },
        ]}
        panel={(row) => (
          <>
            {can("marketplace_requests.write") &&
            row.status === "approved" &&
            str(row.organization_id) &&
            !own(row) ? (
              <div>
                <ActionLink
                  icon="plus"
                  href={href(
                    `/marketplace/requests/new?partner=${encodeURIComponent(str(row.organization_id))}`,
                  )}
                >
                  {t("network.ask")}
                </ActionLink>
              </div>
            ) : null}
            <Facts
              items={[
                {
                  label: t("columns.type"),
                  value: words.partnerType(row.participant_type_key),
                },
                { label: t("columns.cities"), value: cities(row) },
                { label: t("columns.fleet"), value: fleet(row) },
                {
                  label: t("columns.score"),
                  value: score(row) || t("network.noScore"),
                },
                {
                  label: t("network.jobs"),
                  value:
                    Number(row.rating_count) > 0
                      ? format.number(row.rating_count)
                      : "",
                },
                {
                  label: t("network.legalName"),
                  value:
                    str(row.legal_name) !== str(row.display_name)
                      ? str(row.legal_name)
                      : "",
                },
                {
                  label: t("network.email"),
                  value: str(row.contact_email) ? (
                    <a
                      className="inline-flex min-h-[24px] min-w-[24px] items-center break-all rounded underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
                      href={`mailto:${str(row.contact_email)}`}
                    >
                      {str(row.contact_email)}
                    </a>
                  ) : (
                    ""
                  ),
                },
                {
                  label: t("network.phone"),
                  value: str(row.contact_phone) ? (
                    <a
                      className="inline-flex min-h-[24px] min-w-[24px] items-center rounded underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
                      href={`tel:${str(row.contact_phone)}`}
                    >
                      {str(row.contact_phone)}
                    </a>
                  ) : (
                    ""
                  ),
                },
                {
                  label: t("columns.verified"),
                  value: format.date(row.last_verified_at),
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
        empty={t("network.empty")}
      />
    </Screen>
  );
}

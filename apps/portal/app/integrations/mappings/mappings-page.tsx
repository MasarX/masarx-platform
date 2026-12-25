"use client";

import { useTranslations } from "next-intl";
import {
  ActionLink,
  Card,
  Blank,
  Facts,
  PageHead,
  Screen,
  Technical,
  type Tone,
} from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";

type SearchParams = Record<string, string | string[] | undefined>;

/** Where a new connection starts from, carried over from the page that sent the person here. */
const STUDIO_KEYS = [
  "artifact",
  "resource",
  "webhook_source_id",
  "operation_template_id",
  "api_route_id",
  "plugin_id",
  "workflow_template_id",
];
const KINDS = [
  "tabular_import",
  "webhook_inbound",
  "api_outbound",
  "integration_plugin",
];
export const WRITES = [
  "mappings.write",
  "integration_plugins.write",
  "webhooks.write",
  "system.write",
];

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A saved name when there is one, else the readable part of the key, never an id. */
export function mappingName(row: Row): string {
  const config =
    row.mapping_config && typeof row.mapping_config === "object"
      ? (row.mapping_config as Record<string, unknown>)
      : {};
  const given =
    text(config.profile_name) || text(config.label) || text(config.name);
  if (given) return given;
  const key = text(row.mapping_key);
  if (/^integration_plugin:/.test(key)) return "";
  const parts = key.replace(UUID, "").split("::").filter(Boolean);
  const words = (
    parts[0] === "tabular_import" && parts[2] ? parts[2] : parts.join(" ")
  )
    .replace(/[_:\-]+/g, " ")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function PortalMappingsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const t = useTranslations("portal.mapping");
  const { can, href } = usePortal();
  const format = useFormat();
  const query = new URLSearchParams();
  STUDIO_KEYS.forEach((key) => {
    const value = searchParams[key];
    const first = Array.isArray(value) ? value[0] : value;
    if (first) query.set(key, first);
  });
  const studio = `/integrations/mappings/new${query.toString() ? `?${query}` : ""}`;
  const writes = WRITES.some(can);
  const kind = (row: Row) =>
    KINDS.includes(text(row.mapping_type))
      ? t(`artifacts.${text(row.mapping_type)}`)
      : text(row.mapping_type).replace(/_/g, " ");
  const name = (row: Row) =>
    mappingName(row) || t("list.unnamed", { kind: kind(row) });
  const target = (row: Row) => {
    const value = text(row.target);
    return value
      ? t.has(`targets.${value.replace(/\./g, "_")}`)
        ? t(`targets.${value.replace(/\./g, "_")}`)
        : value.replace(/[._]/g, " ")
      : "";
  };
  const status = (row: Row): { label: string; tone: Tone } =>
    row.is_in_use
      ? { label: t("list.used"), tone: "success" }
      : { label: t("list.unused"), tone: "neutral" };
  const count = (value: unknown) => (typeof value === "number" ? value : 0);

  return (
    <Screen data-testid="portal-mappings-ready">
      <PageHead
        title={t("title")}
        actions={
          <>
            {can("mappings.read") ? (
              <ActionLink href={href("/resources/mapping_operation_reports")}>
                {t("past")}
              </ActionLink>
            ) : null}
            <ActionLink href={href("/onboarding/readiness")}>
              {t("list.setup")}
            </ActionLink>
            {writes ? (
              <ActionLink href={href(studio)} kind="main" icon="plus">
                {t("newTitle")}
              </ActionLink>
            ) : null}
          </>
        }
      />
      {can("mappings.read") ? (
        <Workbench
          id="mappings"
          label={t("title")}
          source={{
            resource: "mapping_config_directory",
            searchKeys: ["mapping_key"],
            sort: { key: "updated_at", direction: "desc" },
          }}
          rowId={(row) => text(row.id)}
          title={name}
          status={status}
          sub={kind}
          subEnd={(row) => format.day(row.updated_at)}
          views={[
            { key: "all", label: t("list.all") },
            {
              key: "used",
              label: t("list.used"),
              filters: { is_in_use: "true" },
            },
            {
              key: "unused",
              label: t("list.unused"),
              filters: { is_in_use: "false" },
            },
          ]}
          filters={[
            {
              key: "mapping_type",
              label: t("source.what"),
              options: KINDS.slice(0, 3).map((value) => ({
                value,
                label: t(`artifacts.${value}`),
              })),
            },
          ]}
          groups={["mapping_type"]}
          columns={[
            {
              key: "mapping_key",
              label: t("list.name"),
              sortable: true,
              value: name,
            },
            {
              key: "mapping_type",
              label: t("source.what"),
              sortable: true,
              value: kind,
            },
            {
              key: "target",
              label: t("source.creates"),
              sortable: true,
              value: target,
            },
            {
              key: "rules_count",
              label: t("list.fields"),
              sortable: true,
              mono: true,
              align: "end",
              hidden: true,
            },
            {
              key: "is_in_use",
              label: t("list.state"),
              sortable: true,
              value: (row) => status(row).label,
            },
            {
              key: "updated_at",
              label: t("list.updated"),
              sortable: true,
              value: (row) => format.dateTime(row.updated_at),
            },
          ]}
          panel={(row) => (
            <>
              <Facts
                items={[
                  { label: t("source.what"), value: kind(row) },
                  { label: t("source.creates"), value: target(row) },
                  {
                    label: t("list.fields"),
                    value: format.number(count(row.rules_count)),
                  },
                  {
                    label: t("list.usedBy"),
                    value: t("list.uses", {
                      count:
                        count(row.source_count) +
                        count(row.api_route_count) +
                        count(row.rule_usage_count),
                    }),
                  },
                  {
                    label: t("list.updated"),
                    value: format.dateTime(row.updated_at),
                  },
                ].filter((item) => item.value)}
              />
              <Technical label={t("technical")}>
                <Facts
                  items={[
                    { label: t("list.id"), value: text(row.id), mono: true },
                    {
                      label: t("list.key"),
                      value: text(row.mapping_key),
                      mono: true,
                    },
                    {
                      label: t("list.version"),
                      value: String(row.mapping_version ?? ""),
                      mono: true,
                    },
                  ].filter((item) => item.value)}
                />
              </Technical>
            </>
          )}
          empty={t("list.empty")}
          testId="portal-mappings-table"
        />
      ) : (
        <Card>
          <Blank>{t(writes ? "list.noList" : "list.notAllowed")}</Blank>
        </Card>
      )}
    </Screen>
  );
}

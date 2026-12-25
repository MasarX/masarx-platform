"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts, PageHead, Screen, type Tone } from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";
import { NotAllowed, WorkflowSections } from "./bits";
import { text, useWorkflows } from "./data";
import { useWorkflowNames } from "./names";

/** Any status other than active means the workflow does not run by itself. */
export function useTemplateWords() {
  const t = useTranslations("portal.templates");
  return {
    status: (value: unknown): { key: string; label: string; tone: Tone } => {
      const key = text(value).toLowerCase();
      if (key === "active") return { key: "on", label: t("status.on"), tone: "success" };
      if (key === "archived" || key === "retired" || key === "inactive") return { key: "off", label: t("status.off"), tone: "neutral" };
      return { key: "draft", label: t("status.draft"), tone: "warning" };
    },
    owner: (value: unknown) => {
      const key = text(value).toLowerCase();
      return t.has(`owners.${key}`) ? t(`owners.${key}`) : t("owners.global");
    },
  };
}

export function TemplateList() {
  const t = useTranslations("portal.templates");
  const names = useWorkflowNames();
  const words = useTemplateWords();
  const format = useFormat();
  const { can, href } = usePortal();
  const workflows = useWorkflows();
  if (!can("workflow_runs.read")) return <NotAllowed title={t("title")} testId="portal-workflow-templates-blocked" />;

  const link = (row: Row) => href(`/workflows/templates/${encodeURIComponent(text(row.id))}`);
  const copy = (row: Row) => href(`/workflows/templates/new?clone=${encodeURIComponent(text(row.id))}`);
  const write = can("workflow_runs.write");
  const view = (key: string) => ({ key, label: t(`views.${key}`), match: (row: Row) => words.status(row.status).key === key });

  return (
    <Screen data-testid={`portal-workflow-templates-${workflows.error ? "error" : "ready"}`}>
      <PageHead
        title={t("title")}
        actions={write ? <ActionLink kind="main" icon="plus" href={href("/workflows/templates/new")}>{t("new")}</ActionLink> : null}
      />
      <WorkflowSections current="workflows" />
      <Workbench
        id="workflows"
        label={t("title")}
        source={{ rows: workflows.data ?? [], loading: workflows.isPending, error: workflows.error, onRetry: () => void workflows.refetch() }}
        rowId={(row) => text(row.id)}
        title={(row) => names.workflow(row.name)}
        status={(row) => words.status(row.status)}
        sub={(row) => words.owner(row.scope_type)}
        subEnd={(row) => t("versionShort", { version: Number(row.version ?? 1) })}
        views={[
          { key: "all", label: t("views.all") },
          { key: "own", label: t("views.own"), match: (row) => row.scope_type !== "global" },
          view("on"),
          view("draft"),
          view("off"),
        ]}
        filters={[
          {
            key: "scope_type",
            label: t("columns.owner"),
            options: ["global", "tenant", "client", "sender"].map((value) => ({ value, label: words.owner(value) })),
          },
        ]}
        groups={["scope_type", "status"]}
        columns={[
          { key: "name", label: t("columns.name"), sortable: true, value: (row) => names.workflow(row.name) },
          {
            key: "status",
            label: t("columns.status"),
            sortable: true,
            value: (row) => words.status(row.status).label,
            cell: (row) => <Chip tone={words.status(row.status).tone}>{words.status(row.status).label}</Chip>,
          },
          { key: "scope_type", label: t("columns.owner"), sortable: true, value: (row) => words.owner(row.scope_type) },
          { key: "version", label: t("columns.version"), sortable: true, align: "end", mono: true, value: (row) => Number(row.version ?? 1) },
          { key: "updated_at", label: t("columns.updated"), sortable: true, value: (row) => text(row.updated_at), cell: (row) => format.dateTime(row.updated_at) },
        ]}
        href={link}
        panel={(row) => (
          <>
            {text(row.description) ? <p className="text-ui-muted"><bdi>{text(row.description)}</bdi></p> : null}
            <div className="flex flex-wrap gap-2">
              <ActionLink kind="line" href={link(row)}>{t("open")}</ActionLink>
              {write ? <ActionLink kind="line" href={copy(row)}>{t("copy")}</ActionLink> : null}
            </div>
            <Facts
              items={[
                { label: t("columns.owner"), value: words.owner(row.scope_type) },
                { label: t("columns.version"), value: String(row.version ?? "") },
                { label: t("columns.updated"), value: format.dateTime(row.updated_at) },
                { label: t("columns.published"), value: format.dateTime(row.published_at) },
              ].filter((item) => item.value)}
            />
          </>
        )}
        empty={t("empty")}
        testId="portal-workflow-templates-table"
      />
    </Screen>
  );
}

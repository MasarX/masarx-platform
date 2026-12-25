"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { ActionButton, ActionLink, Chip, Facts, PageHead, Screen } from "../../_kit";
import { useFormat, usePortal, Workbench, type Row, type WorkbenchProps } from "../../_kit/client";
import { NotAllowed } from "./bits";
import { text, useWorkflows, type Rec } from "./data";
import { FAILED_RUNS, useWorkflowNames } from "./names";
import { useTook } from "./took";
import { RunDialog } from "./run-dialog";
import { againInput } from "./run-again";

const RUNNING = ["pending", "in_progress", "running", "continue"];
const DONE = ["completed", "succeeded"];
const STATUSES = ["pending", "in_progress", "completed", "failed", "timed_out", "cancelled", "skipped", "stopped"];
const STARTS = ["manual", "webhook", "schedule", "domain_event", "api", "legacy_bridge"];

export function RunList() {
  const t = useTranslations("portal.runs");
  const { can } = usePortal();
  if (!can("workflow_runs.read")) return <NotAllowed title={t("title")} testId="portal-workflow-runs-blocked" />;
  return (
    <Screen data-testid="portal-workflow-runs-ready">
      <PageHead title={t("title")} />
      <RunTable source={{ resource: "workflow_runs", sort: { key: "created_at", direction: "desc" } }} />
    </Screen>
  );
}

/** Runs of every workflow, or of one when it is given. */
export function RunTable({ source, templateId }: { source: WorkbenchProps<Row>["source"]; templateId?: string }) {
  const t = useTranslations("portal.runs");
  const names = useWorkflowNames();
  const format = useFormat();
  const took = useTook();
  const { href } = usePortal();
  const workflows = useWorkflows();
  const byId = React.useMemo(() => new Map((workflows.data ?? []).map((row) => [text(row.id), row])), [workflows.data]);
  const status = (row: Row) => names.run(row.workflow_status);
  const failed = (row: Row) => FAILED_RUNS.includes(text(row.workflow_status));
  const name = (row: Row) => {
    const workflow = byId.get(text(row.workflow_template_id));
    return workflow ? names.workflow(workflow.name) : workflows.isPending ? "" : t("removed");
  };
  const start = (value: unknown) => (text(value) && t.has(`starts.${text(value)}`) ? t(`starts.${text(value)}`) : text(value).replace(/_/g, " "));
  const link = (row: Row) => href(`/workflows/runs/${encodeURIComponent(text(row.id))}`);
  const view = (key: string, values: string[]) => ({
    key,
    label: t(`views.${key}`),
    filters: { workflow_status: values },
    match: (row: Row) => values.includes(text(row.workflow_status)),
  });

  return (
    <Workbench
      id={templateId ? "workflow-runs" : "runs"}
      label={t("title")}
      source={source}
      rowId={(row) => text(row.id)}
      title={(row) => (templateId ? format.dateTime(row.created_at) : name(row))}
      status={status}
      sub={(row) => format.dateTime(row.created_at)}
      subEnd={(row) => took(row.started_at, row.completed_at)}
      alert={failed}
      views={[{ key: "all", label: t("views.all") }, view("failed", FAILED_RUNS), view("running", RUNNING), view("done", DONE)]}
      filters={[
        { key: "workflow_status", label: t("columns.status"), options: STATUSES.map((value) => ({ value, label: names.run(value).label })) },
        { key: "entry_point", label: t("columns.start"), options: STARTS.map((value) => ({ value, label: start(value) })) },
      ]}
      groups={["workflow_status", "entry_point", ...(templateId ? [] : ["workflow_template_id"])]}
      columns={[
        ...(templateId ? [] : [{ key: "workflow_template_id", label: t("columns.workflow"), value: name }]),
        {
          key: "created_at",
          label: t("columns.started"),
          sortable: true,
          value: (row: Row) => (templateId ? text(row.created_at) : format.dateTime(row.created_at)),
          cell: (row: Row) => format.dateTime(row.created_at),
        },
        {
          key: "workflow_status",
          label: t("columns.status"),
          sortable: true,
          value: (row) => status(row).label,
          cell: (row) => <Chip tone={status(row).tone}>{status(row).label}</Chip>,
        },
        { key: "took", label: t("columns.took"), align: "end", value: (row) => took(row.started_at, row.completed_at) },
        { key: "entry_point", label: t("columns.start"), sortable: true, value: (row) => start(row.entry_point) },
        { key: "workflow_template_version", label: t("columns.version"), align: "end", mono: true, hidden: true },
      ]}
      href={link}
      panel={(row) => <RunPanel run={row} workflow={byId.get(text(row.workflow_template_id)) ?? null} failed={failed(row)} href={link(row)} />}
      empty={t("empty")}
      testId="portal-workflow-runs-table"
    />
  );
}

function RunPanel({ run, workflow, failed, href }: { run: Row; workflow: Rec | null; failed: boolean; href: string }) {
  const t = useTranslations("portal.runs");
  const names = useWorkflowNames();
  const format = useFormat();
  const took = useTook();
  const { can } = usePortal();
  const [again, setAgain] = React.useState(false);
  const runId = text(run.id);
  const steps = useQuery({
    queryKey: ["resource", "workflow_run_steps", runId],
    enabled: failed,
    queryFn: async () => (await createUiClient().listResource("workflow_run_steps", { workflow_run_id: runId }, 200, 0)).items ?? [],
  });
  const problem = (steps.data ?? []).find((step) => FAILED_RUNS.includes(text(step.step_status)));
  const templateId = text(run.workflow_template_id);

  return (
    <>
      {problem ? <p>{t("stoppedAt", { step: names.step(problem.operation_name) })}</p> : null}
      <div className="flex flex-wrap gap-2">
        <ActionLink kind="main" href={href}>{t("open")}</ActionLink>
        {failed && workflow && can("workflow_runs.write") ? (
          <ActionButton icon="refresh" disabled={steps.isPending} onClick={() => setAgain(true)}>{t("again")}</ActionButton>
        ) : null}
      </div>
      <Facts
        items={[
          { label: t("columns.started"), value: format.dateTime(run.started_at ?? run.created_at) },
          { label: t("columns.took"), value: took(run.started_at, run.completed_at) },
          { label: t("columns.start"), value: text(run.entry_point) && t.has(`starts.${text(run.entry_point)}`) ? t(`starts.${text(run.entry_point)}`) : text(run.entry_point) },
          { label: t("columns.version"), value: String(run.workflow_template_version ?? "") },
        ].filter((item) => item.value)}
      />
      {workflow ? (
        <RunDialog
          open={again}
          onClose={() => setAgain(false)}
          again
          templateId={templateId}
          active={workflow.status === "active"}
          input={againInput(run, steps.data ?? [])}
          testIdPrefix="portal-workflow-run-replay"
        />
      ) : null}
    </>
  );
}

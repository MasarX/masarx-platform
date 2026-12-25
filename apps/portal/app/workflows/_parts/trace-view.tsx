"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatJsonForUi } from "../../../../../packages/ui/src/workflow-run-logs-model";
import { ActionLink, Chip, Facts, PageHead, Screen, Technical, type Tone } from "../../_kit";
import { useFormat, usePortal, Workbench } from "../../_kit/client";
import { NotAllowed } from "./bits";
import { useWorkflows } from "./data";
import { readable, useWorkflowNames } from "./names";
import { mergeTrace, type TraceEvent } from "./trace-events";

const TRACE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Everything recorded for one request, from the three logs, as one list. */
export function TraceView({ correlationId }: { correlationId: string }) {
  const t = useTranslations("portal.trace");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const format = useFormat();
  const { can, href } = usePortal();
  const allowed = can("audit_log.read");
  const workflows = useWorkflows();
  const trace = useQuery({
    queryKey: ["portal-trace", correlationId],
    enabled: allowed,
    // A mistyped link has no records; the server would answer it with an error.
    queryFn: async () => (TRACE_ID.test(correlationId) ? createUiClient().getTrace(correlationId) : null),
  });
  const rows = React.useMemo(() => mergeTrace(trace.data), [trace.data]);
  if (!allowed) return <NotAllowed title={t("title")} testId="portal-trace-blocked" />;

  const word = (group: string, code: string) => (code && t.has(`${group}.${code}`) ? t(`${group}.${code}`) : readable(code));
  const what = (row: TraceEvent) => {
    if (row.kind === "step") return names.step(row.code);
    if (row.kind !== "run") return word("events", row.code);
    const workflow = (workflows.data ?? []).find((entry) => entry.id === row.code);
    return workflow ? t("ran", { name: names.workflow(workflow.name) }) : t("ranOther");
  };
  const status = (row: TraceEvent): { label: string; tone: Tone } => {
    const run = names.run(row.status);
    return { label: t.has(`status.${row.status}`) ? t(`status.${row.status}`) : run.label, tone: row.problem ? "danger" : run.tone };
  };
  const open = (row: TraceEvent) => {
    const id = encodeURIComponent(row.resourceId);
    if (!row.resourceId) return null;
    if (row.resourceType === "workflow_run" && can("workflow_runs.read")) return { href: href(`/workflows/runs/${id}`), label: t("openRun") };
    if (row.resourceType === "shipment") return { href: href(`/resources/shipments?id=${id}`), label: t("openShipment") };
    return null;
  };

  return (
    <Screen data-testid={trace.isPending ? undefined : `portal-trace-${trace.error ? "error" : "ready"}`}>
      <PageHead title={t("title")} />
      <Workbench
        id="trace"
        label={t("title")}
        source={{ rows, loading: trace.isPending, error: trace.error, onRetry: () => void trace.refetch() }}
        rowId={(row) => row.id}
        title={what}
        status={status}
        sub={(row) => format.dateTime(row.time)}
        subEnd={(row) => word("about", row.resourceType)}
        alert={(row) => row.problem}
        views={[
          { key: "all", label: t("views.all") },
          { key: "problems", label: t("views.problems"), match: (row) => row.problem },
        ]}
        groups={["resourceType"]}
        columns={[
          { key: "time", label: t("columns.time"), sortable: true, value: (row) => row.time, cell: (row) => <span className="whitespace-nowrap">{format.dateTime(row.time)}</span> },
          { key: "code", label: t("columns.what"), sortable: true, value: what },
          { key: "status", label: t("columns.status"), sortable: true, value: (row) => status(row).label, cell: (row) => <Chip tone={status(row).tone}>{status(row).label}</Chip> },
          { key: "resourceType", label: t("columns.about"), sortable: true, value: (row) => word("about", row.resourceType) },
          { key: "note", label: t("columns.note"), value: (row) => word("notes", row.note) },
        ]}
        panel={(row) => {
          const target = open(row);
          return (
            <>
              <Facts
                items={[
                  { label: t("columns.time"), value: format.dateTime(row.time) },
                  { label: t("columns.about"), value: word("about", row.resourceType) },
                  { label: t("columns.note"), value: word("notes", row.note) },
                ].filter((item) => item.value)}
              />
              {target ? <div><ActionLink kind="line" href={target.href}>{target.label}</ActionLink></div> : null}
              <Technical label={kit("technical")}>
                <pre dir="ltr" tabIndex={0} aria-label={t("raw")} className="max-h-96 overflow-auto font-mono text-xs">{formatJsonForUi(row.raw)}</pre>
              </Technical>
            </>
          );
        }}
        empty={t("empty")}
        testId="portal-trace-table"
      />
      <Technical label={kit("technical")}>
        <Facts items={[{ label: t("id"), value: correlationId, mono: true }]} />
      </Technical>
    </Screen>
  );
}

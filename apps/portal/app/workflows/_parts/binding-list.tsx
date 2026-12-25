"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { ActionButton, ActionLink, Chip, Facts, Notice, PageHead, Screen, Technical } from "../../_kit";
import { usePortal, Workbench, type Row } from "../../_kit/client";
import { ActionError, Dialog, NotAllowed, WorkflowSections } from "./bits";
import { text, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { useTemplateWords } from "./template-list";

const PREFIX = "portal-workflow-bindings";
type ReadError = { message: string; code?: string } | null;

export type BindingData = {
  scopeType: string | null;
  scopeId: string | null;
  scopeName: string | null;
  bindings: Rec[] | null;
  bindingsError: ReadError;
  /** Every event MasarX knows, set up here or not. Left out when it cannot be read. */
  events: Rec[];
};

type Change = { kind: "own" | "default"; row: Row };

const isOn = (row: Row) => (row.stage_value as Rec | null)?.enabled === true;

/** Which workflow runs at each business event, for this organization, client or sender. */
export function BindingList({ data }: { data: BindingData }) {
  const t = useTranslations("portal.templates.bindings");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const words = useTemplateWords();
  const router = useRouter();
  const [refreshing, startRefresh] = React.useTransition();
  const { can, href } = usePortal();
  const [change, setChange] = React.useState<Change | null>(null);
  if (!can("workflow_runs.read")) return <NotAllowed title={t("title")} testId={`${PREFIX}-blocked`} />;

  const write = can("workflow_runs.write") && data.scopeType !== "global" && data.scopeType !== "platform";
  // Going back to the default keeps a setting at this level, so the workflow's own level decides what is "own".
  const own = (row: Row) => row.requested_scope_type !== "global" && row.is_overridden_at_requested_scope === true && row.workflow_template_scope_type === row.requested_scope_type;
  const refresh = () => startRefresh(() => router.refresh());

  return (
    <Screen data-testid={`${PREFIX}-${data.bindingsError ? "error" : "ready"}`}>
      <PageHead
        title={t("title")}
        sub={data.scopeName ? <span data-testid={`${PREFIX}-scope-summary`}><bdi>{data.scopeName}</bdi></span> : undefined}
      />
      <WorkflowSections current="bindings" />
      <Workbench
        id="workflow-bindings"
        label={t("title")}
        source={{ rows: data.bindings ?? [], loading: refreshing && !data.bindings, error: data.bindingsError, onRetry: refresh }}
        rowId={(row) => `${text(row.binding_key)}.${text(row.stage_key)}`}
        title={(row) => t("eventStage", { event: names.event(row.binding_key), stage: names.stage(row.stage_key) })}
        status={(row) => ({ label: t(isOn(row) ? "on" : "off"), tone: isOn(row) ? "success" : "neutral" })}
        sub={(row) => t(own(row) ? "own" : "inherited")}
        views={[
          { key: "all", label: t("views.all") },
          { key: "own", label: t("views.own"), match: own },
          { key: "inherited", label: t("views.inherited"), match: (row) => !own(row) },
        ]}
        groups={["binding_key"]}
        columns={[
          { key: "stage_key", label: t("columns.when"), sortable: true, value: (row) => t("eventStage", { event: names.event(row.binding_key), stage: names.stage(row.stage_key) }) },
          {
            key: "workflow_template_name",
            label: t("columns.workflow"),
            sortable: true,
            value: (row) => (text(row.workflow_template_id) ? names.workflow(row.workflow_template_name) : t("noWorkflow")),
          },
          { key: "enabled", label: t("columns.status"), value: (row) => t(isOn(row) ? "on" : "off"), cell: (row) => <Chip tone={isOn(row) ? "success" : "neutral"}>{t(isOn(row) ? "on" : "off")}</Chip> },
          { key: "own", label: t("columns.setBy"), value: (row) => (own(row) ? t("own") : words.owner(row.resolved_scope_type)) },
          { key: "binding_key", label: t("columns.event"), hidden: true, value: (row) => names.event(row.binding_key) },
        ]}
        panel={(row) => {
          const id = text(row.workflow_template_id);
          return (
            <>
              <Facts
                items={[
                  { label: t("columns.workflow"), value: id ? names.workflow(row.workflow_template_name) : t("noWorkflow") },
                  { label: t("columns.setBy"), value: own(row) ? t("own") : words.owner(row.resolved_scope_type) },
                ]}
              />
              <div className="flex flex-wrap gap-2">
                {id ? <ActionLink kind="line" href={href(`/workflows/templates/${encodeURIComponent(id)}`)}>{t("open")}</ActionLink> : null}
                {write && !own(row) ? <ActionButton onClick={() => setChange({ kind: "own", row })}>{t("makeOwn")}</ActionButton> : null}
                {write && own(row) ? <ActionButton onClick={() => setChange({ kind: "default", row })}>{t("useDefault")}</ActionButton> : null}
              </div>
              {can("workflow_runs.write") ? null : <Notice tone="neutral">{t("readOnly")}</Notice>}
            </>
          );
        }}
        empty={t("none")}
        testId={`${PREFIX}-bindings-table`}
      />
      {data.events.length ? (
        <Technical label={t("events.title")}>
          <ul data-testid={`${PREFIX}-events`}>
            {data.events.map((event) => {
              const open = event.configurability_status === "workflow_configurable";
              const count = Number(event.registered_stage_count) || 0;
              return (
                <li key={text(event.binding_key)} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-ui-border/70 py-3 first:border-t-0">
                  <div className="min-w-0 flex-1 basis-52">
                    <div className="font-medium">{names.event(event.binding_key)}</div>
                    <div className="text-[13px] text-ui-subtle">{t("events.count", { count })}</div>
                  </div>
                  <Chip tone={open ? "success" : "neutral"}>{t(open ? "events.open" : "events.fixed")}</Chip>
                </li>
              );
            })}
          </ul>
        </Technical>
      ) : null}
      <Technical label={kit("technical")}>
        <Facts
          items={[
            { label: t("ids.scope"), value: [data.scopeType, data.scopeId].filter(Boolean).join(" "), mono: true },
          ].filter((item) => item.value)}
        />
      </Technical>
      {change ? <ChangeDialog change={change} data={data} onClose={() => setChange(null)} onDone={refresh} /> : null}
    </Screen>
  );
}

function ChangeDialog({ change, data, onClose, onDone }: { change: Change; data: BindingData; onClose: () => void; onDone: () => void }) {
  const t = useTranslations(`portal.templates.bindings.change.${change.kind}`);
  const names = useWorkflowNames();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await createUiClient().rpc<{ ok?: boolean } | null>(change.kind === "own" ? "ui_workflow_binding_clone_override_v1" : "ui_workflow_binding_reset_override_v1", {
        p_binding_key: text(change.row.binding_key),
        p_stage_key: text(change.row.stage_key),
        p_scope_type: data.scopeType,
        p_scope_id: data.scopeId,
      });
      if (result?.ok === false) throw new Error(t("failed"));
      toast({ tone: "success", title: t("done") });
      void queryClient.invalidateQueries({ queryKey: ["resource"] });
      onDone();
      onClose();
    } catch (error) {
      setProblem(formatUiError(error, t("failed")));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("title")}
      testId={`${PREFIX}-change-dialog`}
      actions={<ActionButton kind={change.kind === "own" ? "main" : "danger"} busy={busy} onClick={() => void save()}>{t("confirm")}</ActionButton>}
    >
      <p>{t("body", { stage: names.stage(change.row.stage_key) })}</p>
      {problem ? <ActionError>{problem}</ActionError> : null}
    </Dialog>
  );
}

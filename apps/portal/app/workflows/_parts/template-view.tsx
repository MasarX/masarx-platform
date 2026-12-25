"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, Tabs, TabsContent, TabsList, TabsTrigger } from "@masarx/ui/client";
import { listAllResources } from "../../../../../packages/ui/src/resource-list-utils";
import { resolveWorkflowScheduleTemplateGuide } from "../../../../../packages/ui/src/workflow-schedule-template-guide";
import { ActionButton, ActionLink, Blank, Card, Chip, Facts, Notice, PageHead, Screen, Technical } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { Failed, linkClasses, Loading, NotAllowed } from "./bits";
import { text, useWorkflows, type Rec } from "./data";
import { WorkflowLinks } from "./duplicates";
import { useWorkflowNames } from "./names";
import { RunDialog } from "./run-dialog";
import { RunTable } from "./run-list";
import { StatusDialog, STATUSES, type TemplateStatus } from "./status-dialog";
import { useTemplateWords } from "./template-list";
import { TemplateSteps } from "./template-steps";

const PREFIX = "portal-workflow-template-studio";
const FlowBuilder = dynamic(
  () => import("../../../../../packages/ui/src/workflow-template-steps-builder").then((module) => module.WorkflowTemplateStepsBuilder),
  { ssr: false, loading: () => <Loading /> }
);
const SchedulePanel = dynamic(
  () => import("../../../../../packages/ui/src/workflow-schedule-triggers-panel").then((module) => module.WorkflowScheduleTriggersPanel),
  { ssr: false, loading: () => <Loading /> }
);
const AfterRunPanel = dynamic(
  () => import("../../../../../packages/ui/src/workflow-run-triggers-panel").then((module) => module.WorkflowRunTriggersPanel),
  { ssr: false, loading: () => <Loading /> }
);

const TABS = ["steps", "flow", "starts", "runs", "duplicates"] as const;
type Tab = (typeof TABS)[number];
const HASHES: Record<Tab, string> = { steps: "", flow: "#flow", starts: "#workflow-triggers", runs: "#runs", duplicates: "#workflow-overlaps" };
const REORDER = { capability: "workflow_runs.write", order_column: "sequence_order", group_column: "workflow_template_id" };

/** The open tab is in the address, because the flow view and older links point at these hashes. */
function useHashTab(): [Tab, (tab: Tab) => void] {
  const [tab, setTab] = React.useState<Tab>("steps");
  React.useEffect(() => {
    const read = () => setTab(TABS.find((key) => HASHES[key] && HASHES[key] === window.location.hash) ?? "steps");
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  return [
    tab,
    (next) => {
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${HASHES[next]}`);
      setTab(next);
    },
  ];
}

function useRows(key: string, templateId: string, enabled: boolean, load: () => Promise<{ items?: Rec[] | null }>) {
  return useQuery({ queryKey: ["resource", key, templateId], enabled, queryFn: async () => (await load()).items ?? [] });
}

export function TemplateView({ templateId }: { templateId: string }) {
  const t = useTranslations("portal.templates.detail");
  const list = useTranslations("portal.templates");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const words = useTemplateWords();
  const format = useFormat();
  const portal = usePortal();
  const { can, href } = portal;
  const [tab, setTab] = useHashTab();
  const [testing, setTesting] = React.useState(false);
  const [change, setChange] = React.useState<TemplateStatus | null>(null);
  const [focusStep, setFocusStep] = React.useState<string | null>(null);
  const allowed = can("workflow_runs.read");
  const webhookBlocked = !can("webhooks.read") || !can("settings.read");

  const template = useQuery({
    queryKey: ["resource", "workflow_templates", templateId],
    enabled: allowed,
    queryFn: async () => (await createUiClient().getResource("workflow_templates", templateId)) ?? null,
  });
  const found = Boolean(template.data);
  const workflows = useWorkflows();
  const steps = useRows("workflow_template_steps", templateId, allowed, () =>
    listAllResources(createUiClient(), "workflow_template_steps", { workflow_template_id: templateId }, 200, { key: "sequence_order", direction: "asc" })
  );
  const runs = useRows("workflow_runs", templateId, allowed, () =>
    createUiClient().listResource("workflow_runs", { workflow_template_id: templateId }, 100, 0, { key: "created_at", direction: "desc" })
  );
  const starts = found && (tab === "flow" || tab === "starts");
  const schedules = useRows("workflow_schedule_triggers", templateId, starts, () =>
    listAllResources(createUiClient(), "workflow_schedule_triggers", { workflow_template_id: templateId }, 200, { key: "next_run_at", direction: "asc" })
  );
  const incoming = useRows("workflow_run_triggers_in", templateId, starts, () =>
    listAllResources(createUiClient(), "workflow_run_triggers", { target_workflow_template_id: templateId }, 200, { key: "updated_at", direction: "desc" })
  );
  const outgoing = useRows("workflow_run_triggers_out", templateId, starts, () =>
    listAllResources(createUiClient(), "workflow_run_triggers", { source_workflow_template_id: templateId }, 200, { key: "updated_at", direction: "desc" })
  );
  const webhooks = useRows("webhook_sources", templateId, starts && !webhookBlocked, () => loadWebhooks(templateId));

  // The flow view opens a step from its card; the card exists only once the view has drawn.
  React.useEffect(() => {
    if (tab !== "flow" || !focusStep) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      const card = document.querySelector<HTMLElement>(`[data-testid="${PREFIX}-steps-flow-step-card-${CSS.escape(focusStep)}"]`);
      tries += 1;
      if (card) card.click();
      if (card || tries > 40) {
        window.clearInterval(timer);
        setFocusStep(null);
      }
    }, 150);
    return () => window.clearInterval(timer);
  }, [tab, focusStep]);

  if (!allowed) return <NotAllowed title={list("title")} testId={`${PREFIX}-blocked`} />;
  const back = { href: href("/workflows/templates"), label: list("title") };
  const row = template.data;
  if (!row) {
    const missing = !template.isPending && (!template.error || /not found|invalid input syntax/i.test(String((template.error as Error).message)));
    return (
      <Screen data-testid={template.isPending ? undefined : `${PREFIX}-${missing ? "not-found" : "error"}`}>
        <PageHead back={back} title={t("one")} />
        <Card>
          {template.isPending ? (
            <Loading />
          ) : missing ? (
            <Blank action={<ActionLink href={back.href}>{t("seeAll")}</ActionLink>}>{t("notFound")}</Blank>
          ) : (
            <Failed error={template.error} message={t("failed")} onRetry={() => void template.refetch()} />
          )}
        </Card>
      </Screen>
    );
  }

  const state = words.status(row.status);
  const current = (STATUSES as readonly string[]).includes(text(row.status)) ? (text(row.status) as TemplateStatus) : "archived";
  const active = current === "active";
  const global = row.scope_type === "global";
  const write = can("workflow_runs.write");
  const system = can("system.write");
  // The server takes step changes on a shared or running workflow only from people who manage the system.
  const editable = write && ((!global && !active) || system);
  // Turning one on, or changing one that is on or shared, needs the same.
  const canSwitch = write && system;
  const canArchive = write && (system || (!global && !active));
  const copyHref = href(`/workflows/templates/new?clone=${encodeURIComponent(templateId)}`);
  const checksum = text(row.steps_checksum);
  const same = checksum ? (workflows.data ?? []).filter((entry) => entry.id !== templateId && entry.steps_checksum === checksum) : [];
  const problem = (query: { error: unknown }) => (query.error ? formatUiError(query.error, t("failed")) : null);
  const guide = resolveWorkflowScheduleTemplateGuide(steps.data ?? []);

  return (
    <Screen data-testid={`${PREFIX}-ready`}>
      <PageHead
        back={back}
        title={names.workflow(row.name)}
        status={<Chip tone={state.tone}>{`${state.label} · ${list("versionShort", { version: Number(row.version ?? 1) })}`}</Chip>}
        actions={
          <>
            {can("automation_marketplace.publish") ? (
              <ActionLink kind="quiet" href={href(`/automation/marketplace/publish?asset_kind=workflow_template&source_id=${encodeURIComponent(templateId)}`)}>{t("share")}</ActionLink>
            ) : null}
            {write ? <ActionLink kind="line" href={copyHref}>{list("copy")}</ActionLink> : null}
            {write ? <ActionButton onClick={() => setTesting(true)} data-testid={`${PREFIX}-actions-test-run`}>{t("test")}</ActionButton> : null}
            {canSwitch || canArchive ? (
              <ActionButton
                kind={!active && canSwitch ? "main" : "line"}
                onClick={() => setChange(active ? "archived" : canSwitch ? "active" : current === "draft" ? "archived" : "draft")}
                data-testid={`${PREFIX}-actions-status`}
              >
                {t(active ? "turnOff" : canSwitch ? "turnOn" : "changeStatus")}
              </ActionButton>
            ) : null}
          </>
        }
      />
      {editable && (active || global) ? <Notice tone="warning">{t(global ? "liveShared" : "live")}</Notice> : null}
      {editable ? null : (
        <Notice
          tone="neutral"
          actions={write ? <ActionLink kind="line" size="sm" href={copyHref}>{t("makeOwn")}</ActionLink> : null}
        >
          {t(!write ? "readOnly" : global ? "shared" : "isOn")}
        </Notice>
      )}
      <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)}>
        <TabsList aria-label={t("tabs.label")} className="flex w-full overflow-x-auto">
          {TABS.map((key) => (
            <TabsTrigger
              key={key}
              value={key}
              data-testid={key === "flow" ? `${PREFIX}-steps-tab-flow` : `${PREFIX}-tab-${key}`}
              className="min-h-[44px] shrink-0 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent data-[state=active]:border-ui-accent md:min-h-[38px]"
            >
              {t(`tabs.${key}`)}
              {key === "duplicates" && same.length ? <span className="ms-1.5 text-ui-subtle">{format.number(same.length)}</span> : null}
            </TabsTrigger>
          ))}
        </TabsList>
        {tab === "steps" || tab === "flow" ? (
          steps.isPending ? (
            <Card><Loading /></Card>
          ) : steps.error ? (
            <Card><Failed error={steps.error} message={t("stepsFailed")} onRetry={() => void steps.refetch()} testId={`${PREFIX}-steps-error`} /></Card>
          ) : (
            <div data-testid={`${PREFIX}-steps-ready`}>
              <TabsContent value="steps">
                <Card flush>
                  <TemplateSteps
                    templateId={templateId}
                    steps={steps.data}
                    editable={editable}
                    onMore={(id) => {
                      setFocusStep(id);
                      setTab("flow");
                    }}
                  />
                </Card>
              </TabsContent>
              <TabsContent value="flow">
                <FlowBuilder
                  resourceKey="workflow_template_steps"
                  workflowTemplateId={templateId}
                  templateStatus={text(row.status)}
                  templateWritable={editable}
                  steps={steps.data}
                  runs={runs.data ?? []}
                  appBasePath={portal.basePath}
                  triggers={(webhooks.data ?? []).map((source) => ({ ...source, webhook_source_id: source.id }))}
                  workflowTemplates={workflows.data ?? []}
                  incomingRunTriggers={incoming.data ?? []}
                  outgoingRunTriggers={outgoing.data ?? []}
                  workflowTemplatesError={problem(workflows)}
                  workflowRunTriggersError={problem(incoming) ?? problem(outgoing)}
                  scheduleTriggers={schedules.data ?? []}
                  scheduleTriggersTotal={schedules.data?.length ?? null}
                  scheduleTriggersError={problem(schedules)}
                  scheduleTemplateGuide={guide}
                  webhookTriggersDeniedReason={webhookBlocked ? (can("webhooks.read") ? "settings.read" : "webhooks.read") : null}
                  webhookTriggersError={problem(webhooks)}
                  triggersHref={HASHES.starts}
                  overlapCount={same.length}
                  overlapsHref={HASHES.duplicates}
                  idKey="id"
                  layout="flow"
                  reorder={REORDER}
                  capabilities={portal.capabilities}
                  capabilityWrite="workflow_runs.write"
                  testIdPrefix={`${PREFIX}-steps-flow`}
                />
              </TabsContent>
            </div>
          )
        ) : null}
        <TabsContent value="starts" className="flex flex-col gap-4">
          {schedules.isPending || incoming.isPending || outgoing.isPending ? (
            <Card><Loading /></Card>
          ) : (
            <div data-testid={`${PREFIX}-triggers-ready`} className="flex flex-col gap-4">
              <Card>
                {schedules.error ? (
                  <Failed error={schedules.error} message={t("startsFailed")} onRetry={() => void schedules.refetch()} />
                ) : (
                  <SchedulePanel
                    workflowTemplateId={templateId}
                    triggers={schedules.data}
                    triggersTotal={schedules.data.length}
                    appBasePath={portal.basePath}
                    templateStatus={text(row.status)}
                    scheduleTemplateGuide={guide}
                    capabilities={portal.capabilities}
                    testIdPrefix={`${PREFIX}-triggers-schedules`}
                  />
                )}
              </Card>
              <Card>
                {incoming.error || outgoing.error ? (
                  <Failed
                    error={incoming.error ?? outgoing.error}
                    message={t("startsFailed")}
                    onRetry={() => {
                      void incoming.refetch();
                      void outgoing.refetch();
                    }}
                  />
                ) : (
                  <AfterRunPanel
                    workflowTemplateId={templateId}
                    incomingTriggers={incoming.data}
                    outgoingTriggers={outgoing.data}
                    workflowTemplates={workflows.data ?? []}
                    appBasePath={portal.basePath}
                    capabilities={portal.capabilities}
                    testIdPrefix={`${PREFIX}-triggers-workflow-runs`}
                  />
                )}
              </Card>
              <Webhooks blocked={webhookBlocked} query={webhooks} />
            </div>
          )}
        </TabsContent>
        <TabsContent value="runs">
          <RunTable
            source={{ rows: runs.data ?? [], loading: runs.isPending, error: runs.error, onRetry: () => void runs.refetch() }}
            templateId={templateId}
          />
        </TabsContent>
        <TabsContent value="duplicates">
          <Card>
            {workflows.isPending ? (
              <Loading />
            ) : workflows.error ? (
              <Failed error={workflows.error} message={t("failed")} onRetry={() => void workflows.refetch()} />
            ) : same.length ? (
              <WorkflowLinks rows={same} />
            ) : (
              <Blank>{t("noDuplicates")}</Blank>
            )}
          </Card>
        </TabsContent>
      </Tabs>
      <Technical label={kit("technical")}>
        <div data-testid={`${PREFIX}-details-ready`}>
          <Facts
            items={[
              { label: t("ids.about"), value: text(row.description) },
              { label: t("ids.name"), value: text(row.name), mono: true },
              { label: t("ids.id"), value: templateId, mono: true },
              { label: list("columns.owner"), value: words.owner(row.scope_type) },
              { label: t("ids.scope"), value: text(row.scope_id), mono: true },
              { label: t("ids.checksum"), value: checksum, mono: true },
              { label: t("ids.created"), value: format.dateTime(row.created_at) },
              { label: list("columns.updated"), value: format.dateTime(row.updated_at) },
              { label: list("columns.published"), value: format.dateTime(row.published_at) },
              { label: t("ids.retired"), value: format.dateTime(row.retired_at) },
            ].filter((item) => item.value)}
          />
        </div>
      </Technical>
      <RunDialog open={testing} onClose={() => setTesting(false)} templateId={templateId} active={active} testIdPrefix={`${PREFIX}-actions`} />
      {change ? (
        <StatusDialog
          open
          onClose={() => setChange(null)}
          templateId={templateId}
          current={current}
          target={change}
          allowActive={canSwitch}
          testIdPrefix={`${PREFIX}-actions`}
        />
      ) : null}
    </Screen>
  );
}

/** A webhook source names its workflow in its policy, not on the source, so each policy is read. */
async function loadWebhooks(templateId: string): Promise<{ items: Rec[] }> {
  const ui = createUiClient();
  const sources = (await listAllResources(ui, "webhook_sources", {}, 200, { key: "created_at", direction: "desc" })).items ?? [];
  const items = await Promise.all(
    sources.map(async (source) => {
      try {
        const policy = await ui.settingsPreview({ category: "webhook_ingest_policy", scopeType: "source", scopeId: text(source.id) });
        const workflow = (policy?.value as { workflow?: { template_id?: unknown } } | null | undefined)?.workflow;
        return text(workflow?.template_id) === templateId ? source : null;
      } catch {
        // One unreadable policy must not hide the other sources; it is reported in Settings.
        return null;
      }
    })
  );
  return { items: items.filter((source): source is Rec => source !== null) };
}

function Webhooks({ blocked, query }: { blocked: boolean; query: { data?: Rec[]; isPending: boolean; error: unknown; refetch: () => unknown } }) {
  const t = useTranslations("portal.templates.detail.webhooks");
  const { href } = usePortal();
  return (
    <Card
      title={t("title")}
      actions={
        blocked ? null : (
          <>
            <ActionLink kind="quiet" size="sm" href={href("/resources/webhook_sources")}>{t("all")}</ActionLink>
            <ActionLink kind="quiet" size="sm" href={href("/settings/request?category=webhook_ingest_policy&scope_type=global")}>{t("default")}</ActionLink>
          </>
        )
      }
    >
      {blocked ? (
        <p className="text-ui-muted">{t("notAllowed")}</p>
      ) : query.isPending ? (
        <Loading rows={2} />
      ) : query.error ? (
        <Failed error={query.error} message={t("failed")} onRetry={() => void query.refetch()} />
      ) : query.data?.length ? (
        <ul className="divide-y divide-ui-border/70">
          {query.data.map((source) => {
            const id = encodeURIComponent(text(source.id));
            return (
              <li key={id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                <span className="min-w-0 flex-1 basis-40 font-medium"><bdi>{text(source.name) || text(source.source_identifier)}</bdi></span>
                <Link className={linkClasses} href={href(`/resources/webhook_sources?id=${id}`)}>{t("open")}</Link>
                <Link className={linkClasses} href={href(`/settings/request?category=webhook_ingest_policy&scope_type=source&scope_id=${id}`)}>{t("change")}</Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-ui-muted">{t("none")}</p>
      )}
    </Card>
  );
}

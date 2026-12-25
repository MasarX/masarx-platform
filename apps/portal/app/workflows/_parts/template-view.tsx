"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@masarx/ui/client";
import { listAllResources } from "../../../../../packages/ui/src/resource-list-utils";
import { resolveWorkflowScheduleTemplateGuide } from "../../../../../packages/ui/src/workflow-schedule-template-guide";
import { ActionButton, ActionLink, Blank, Card, Chip, Facts, Notice, PageHead, Screen, Technical } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { Failed, Loading, NotAllowed } from "./bits";
import { text, useWorkflows, type Rec } from "./data";
import { WorkflowLinks } from "./duplicates";
import { useWorkflowNames } from "./names";
import { RunDialog } from "./run-dialog";
import { RunTable } from "./run-list";
import { StatusDialog, STATUSES, type TemplateStatus } from "./status-dialog";
import { useTemplateWords } from "./template-list";
import { StartsWhen, useStartWords } from "./starts-when";
import { TemplateSteps } from "./template-steps";

const PREFIX = "portal-workflow-template-studio";
const TABS = ["steps", "flow", "starts", "runs", "duplicates"] as const;
type Tab = (typeof TABS)[number];
const HASHES: Record<Tab, string> = { steps: "", flow: "#flow", starts: "#workflow-triggers", runs: "#runs", duplicates: "#workflow-overlaps" };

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

  const startWords = useStartWords();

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
  const startLines = [
    ...(schedules.data ?? []).map((entry) => ({ kind: "schedule" as const, id: "", row: entry })),
    ...(incoming.data ?? []).map((entry) => ({ kind: "after" as const, id: "", row: entry })),
    ...(webhooks.data ?? []).map((entry) => ({ kind: "message" as const, id: "", row: entry })),
  ].filter((entry) => entry.kind === "message" || entry.row.enabled === true).map(startWords.sentence);

  return (
    <Screen data-testid={`${PREFIX}-ready`}>
      <PageHead
        back={back}
        title={names.workflow(row.name)}
        status={<Chip tone={state.tone}>{`${state.label} · ${list("versionShort", { version: Number(row.version ?? 1) })}`}</Chip>}
        actions={
          <>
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
            <TabsContent value={tab} data-testid={`${PREFIX}-steps-ready`}>
              <Card flush className="overflow-hidden">
                <TemplateSteps
                  templateId={templateId}
                  steps={steps.data}
                  runs={runs.data ?? []}
                  starts={startLines}
                  startsKnown={!webhookBlocked && [schedules, incoming, webhooks].every((query) => query.isSuccess)}
                  view={tab === "flow" ? "flow" : "list"}
                  editable={editable}
                  onOpenStarts={() => setTab("starts")}
                />
              </Card>
            </TabsContent>
          )
        ) : null}
        <TabsContent value="starts">
          <StartsWhen
            templateId={templateId}
            active={active}
            guide={resolveWorkflowScheduleTemplateGuide(steps.data ?? [])}
            schedules={schedules}
            incoming={incoming}
            outgoing={outgoing}
            messages={webhooks}
            messagesBlocked={webhookBlocked}
          />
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

export function webhookWorkflows(policy: unknown): string[] {
  type Choice = { template_id?: unknown };
  const workflow = (policy as { workflow?: Choice & { templates_by_intent?: Record<string, Choice | null> } } | null | undefined)?.workflow;
  // One workflow for the source, or one for each kind of message it sends.
  return [workflow, ...Object.values(workflow?.templates_by_intent ?? {})].map((choice) => text(choice?.template_id)).filter(Boolean);
}

/** A webhook source names its workflow in its policy, not on the source, so each policy is read. */
async function loadWebhooks(templateId: string): Promise<{ items: Rec[] }> {
  const ui = createUiClient();
  const sources = (await listAllResources(ui, "webhook_sources", {}, 200, { key: "created_at", direction: "desc" })).items ?? [];
  const items = await Promise.all(
    sources.map(async (source) => {
      try {
        const policy = await ui.settingsPreview({ category: "webhook_ingest_policy", scopeType: "source", scopeId: text(source.id) });
        return webhookWorkflows(policy?.value).includes(templateId) ? source : null;
      } catch {
        // One unreadable policy must not hide the other sources; it is reported in Settings.
        return null;
      }
    })
  );
  return { items: items.filter((source): source is Rec => source !== null) };
}

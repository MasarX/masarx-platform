"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { confirmBrowserExport, createUiClient } from "@masarx/api";
import { cn, CopyFieldButton, useToast } from "@masarx/ui/client";
import { downloadBlob } from "../../../../../packages/ui/src/file-download";
import { formatJsonForUi, isWorkflowRunLogStepIssue, normalizeWorkflowRunLogSteps, type WorkflowRunLogStep } from "../../../../../packages/ui/src/workflow-run-logs-model";
import { extractWorkflowRunOutputs } from "../../../../../packages/ui/src/workflow-run-outputs";
import { extractWorkflowRunProvenance } from "../../../../../packages/ui/src/workflow-run-provenance-model";
import { extractReplayAudit } from "../../../../../packages/ui/src/workflow-run-replay";
import { ActionButton, ActionLink, Blank, Card, Chip, Facts, Icon, Notice, PageHead, Screen, Split, Technical, type IconName } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { Failed, linkClasses, Loading, NotAllowed } from "./bits";
import { text, useWorkflows } from "./data";
import { FAILED_RUNS, useWorkflowNames } from "./names";
import { againInput } from "./run-again";
import { RunDialog } from "./run-dialog";
import { useTook } from "./took";

const PREFIX = "portal-workflow-run";
const LIVE = ["pending", "in_progress", "running", "continue"];

export function RunView({ runId }: { runId: string }) {
  const t = useTranslations("portal.runs");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const format = useFormat();
  const took = useTook();
  const { can, href } = usePortal();
  const [again, setAgain] = React.useState(false);
  const allowed = can("workflow_runs.read");

  const runQuery = useQuery({
    queryKey: ["resource", "workflow_runs", runId],
    enabled: allowed,
    queryFn: async () => (await createUiClient().getResource("workflow_runs", runId)) ?? null,
    refetchInterval: (query) => (LIVE.includes(text(query.state.data?.workflow_status)) ? 10_000 : false),
  });
  const run = runQuery.data;
  const live = LIVE.includes(text(run?.workflow_status));
  const stepsQuery = useQuery({
    queryKey: ["resource", "workflow_run_steps", runId],
    enabled: allowed,
    queryFn: async () => (await createUiClient().listResource("workflow_run_steps", { workflow_run_id: runId }, 200, 0)).items ?? [],
    refetchInterval: live ? 10_000 : false,
  });
  const workflows = useWorkflows();
  if (!allowed) return <NotAllowed title={t("title")} testId={`${PREFIX}-blocked`} />;

  const back = { href: href("/workflows/runs"), label: t("back") };
  if (!run) {
    return (
      <Screen data-testid={runQuery.isPending ? undefined : `${PREFIX}-error`}>
        <PageHead back={back} title={t("one")} />
        <Card>
          {runQuery.isPending ? <Loading /> : <Failed error={runQuery.error} message={t("notFound")} onRetry={() => void runQuery.refetch()} />}
        </Card>
      </Screen>
    );
  }

  const templateId = text(run.workflow_template_id);
  const workflow = (workflows.data ?? []).find((row) => row.id === templateId) ?? null;
  const status = names.run(run.workflow_status);
  const failed = FAILED_RUNS.includes(text(run.workflow_status));
  const steps = normalizeWorkflowRunLogSteps(stepsQuery.data ?? []);
  const origin = extractWorkflowRunProvenance(run);
  const replay = extractReplayAudit(run.payload ?? run.context);
  const outputs = extractWorkflowRunOutputs(run);
  const start = text(run.entry_point);
  const runLink = (id: string) => (
    <Link className={linkClasses} href={href(`/workflows/runs/${encodeURIComponent(id)}`)}>{t("earlierRun")}</Link>
  );
  const templateHref = href(`/workflows/templates/${encodeURIComponent(templateId)}`);

  return (
    <Screen data-testid={`${PREFIX}-ready`}>
      <PageHead
        back={back}
        title={workflow ? names.workflow(workflow.name) : t("one")}
        status={<Chip tone={status.tone}>{status.label}</Chip>}
        actions={
          <>
            {workflow ? <ActionLink href={templateHref} kind="line">{t("openWorkflow")}</ActionLink> : null}
            {workflow && !live && can("workflow_runs.write") ? (
              <ActionButton
                kind={failed ? "main" : "line"}
                icon="refresh"
                disabled={stepsQuery.isPending}
                onClick={() => setAgain(true)}
                data-testid={`${PREFIX}-replay-test-run`}
              >
                {t(failed ? "again" : "runAgain")}
              </ActionButton>
            ) : null}
          </>
        }
      />
      {failed && stepsQuery.isSuccess && !steps.some(isWorkflowRunLogStepIssue) ? <Notice tone="warning">{t("noReason")}</Notice> : null}
      <Split
        main={
          <>
            <Card title={t("steps")} data-testid={`${PREFIX}-logs`}>
              {stepsQuery.isPending ? (
                <Loading />
              ) : stepsQuery.error && !steps.length ? (
                <Failed error={stepsQuery.error} message={t("stepsFailed")} onRetry={() => void stepsQuery.refetch()} testId={`${PREFIX}-logs-error`} />
              ) : steps.length ? (
                <ol className="divide-y divide-ui-border/70">
                  {steps.map((step) => <StepRow key={step.id} step={step} stopped={failed || !live} />)}
                </ol>
              ) : (
                <Blank>{t("noSteps")}</Blank>
              )}
            </Card>
            {outputs.length ? (
              <Card id="outputs" title={t("files")}>
                <ul className="divide-y divide-ui-border/70">
                  {outputs.map((file) => (
                    <li key={file.url} className="flex min-h-[44px] items-center gap-3 py-2">
                      <span className="min-w-0 flex-1 truncate"><bdi>{file.label}</bdi></span>
                      {file.trustedUrl ? (
                        <a className={linkClasses} href={file.trustedUrl} target="_blank" rel="noreferrer">{t("openFile")}</a>
                      ) : (
                        <CopyFieldButton value={file.url} label={file.label} className="!opacity-100" />
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
            ) : null}
          </>
        }
        side={
          <>
            <Card title={t("thisRun")}>
              <Facts
                items={[
                  { label: t("columns.started"), value: format.dateTime(run.started_at ?? run.created_at) },
                  { label: t("ended"), value: format.dateTime(run.completed_at) },
                  { label: t("columns.took"), value: took(run.started_at ?? run.created_at, run.completed_at) },
                  { label: t("columns.start"), value: start && t.has(`starts.${start}`) ? t(`starts.${start}`) : start.replace(/_/g, " ") },
                  { label: t("columns.version"), value: String(run.workflow_template_version ?? "") },
                  { label: t("replaces"), value: replay?.sourceRunId ? runLink(replay.sourceRunId) : null },
                  { label: t("startedAfter"), value: origin?.sourceWorkflowRunId ? runLink(origin.sourceWorkflowRunId) : null },
                ].filter((item) => item.value)}
              />
              {origin?.correlationId && can("audit_log.read") ? (
                <Link className={linkClasses} href={href(`/observability/trace/${encodeURIComponent(origin.correlationId)}`)}>{t("everything")}</Link>
              ) : null}
            </Card>
            <Technical label={kit("technical")}>
              <Facts
                items={[
                  { label: t("ids.run"), value: runId, mono: true },
                  { label: t("ids.workflow"), value: templateId, mono: true },
                  { label: t("ids.trace"), value: origin?.correlationId, mono: true },
                  { label: t("ids.request"), value: origin?.requestContextId, mono: true },
                  { label: t("ids.once"), value: origin?.idempotencyKey, mono: true },
                  { label: t("ids.schedule"), value: origin?.workflowScheduleTriggerId, mono: true },
                  { label: t("ids.trigger"), value: origin?.workflowRunTriggerId, mono: true },
                ].filter((item) => item.value)}
              />
              <DownloadSteps runId={runId} run={run} steps={stepsQuery.data ?? []} />
            </Technical>
          </>
        }
      />
      {workflow ? (
        <RunDialog
          open={again}
          onClose={() => setAgain(false)}
          again
          templateId={templateId}
          active={workflow.status === "active"}
          input={againInput(run, stepsQuery.data ?? [])}
          testIdPrefix={`${PREFIX}-replay`}
        />
      ) : null}
    </Screen>
  );
}

const MARKS: Record<string, { icon: IconName; tone: string }> = {
  completed: { icon: "check", tone: "bg-ui-success-soft text-ui-success-soft-ink" },
  failed: { icon: "x", tone: "bg-ui-danger-soft text-ui-danger-soft-ink" },
  in_progress: { icon: "refresh", tone: "bg-ui-info-soft text-ui-info-soft-ink" },
};

function StepRow({ step, stopped }: { step: WorkflowRunLogStep; stopped: boolean }) {
  const t = useTranslations("portal.runs");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const format = useFormat();
  const took = useTook();
  const { href } = usePortal();
  const issue = isWorkflowRunLogStepIssue(step);
  const mark = MARKS[issue ? "failed" : (step.status ?? "")] ?? { icon: "clock" as const, tone: "bg-ui-highlight text-ui-muted" };
  const state = step.status === "pending" ? t(stopped ? "notStarted" : "waiting") : names.run(step.status).label;
  const result = formatJsonForUi(step.operationResult);
  const metadata = formatJsonForUi(step.metadata);

  return (
    <li className="flex gap-3 py-3" data-testid={`${PREFIX}-step-${step.id}`}>
      <span className={cn("mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full", mark.tone)}>
        <Icon name={mark.icon} size={14} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h3 className="min-w-0 flex-1 basis-40 font-semibold">{names.step(step.operationName ?? "")}</h3>
          <span className="text-[13px] tabular-nums text-ui-subtle">{format.time(step.completedAt ?? step.startedAt)}</span>
        </div>
        <p className="text-ui-muted">
          {[
            state,
            step.status === "completed" ? took(step.startedAt, step.completedAt) : "",
            (step.retryAttempt ?? 0) > 1 ? t("tries", { count: step.retryAttempt ?? 0 }) : "",
            step.fallbackInvoked ? t("backup") : "",
          ].filter(Boolean).join(" · ")}
        </p>
        {step.lastError ? <Notice tone="danger" className="mt-2"><bdi className="break-words">{step.lastError}</bdi></Notice> : null}
        {step.notes ? <p className="mt-1 whitespace-pre-wrap break-words">{step.notes}</p> : null}
        <details className="mt-1">
          <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-subtle md:min-h-[28px]">{kit("technical")}</summary>
          <Facts
            items={[
              { label: t("ids.step"), value: step.id, mono: true },
              { label: t("ids.operation"), value: step.operationName, mono: true },
              { label: t("ids.queued"), value: format.dateTime(step.enqueuedAt) },
              { label: t("ids.tries"), value: step.retryAttempt === null ? "" : `${step.retryAttempt}/${step.maxRetries ?? 0}`, mono: true },
              {
                label: t("ids.decision"),
                value: step.decisionLogId ? (
                  <Link className={linkClasses} href={href(`/resources/decision_log?id=${encodeURIComponent(step.decisionLogId)}`)}>{t("openDecision")}</Link>
                ) : null,
              },
            ].filter((item) => item.value)}
          />
          {[result, metadata].map((json, index) =>
            json ? (
              <pre key={index} dir="ltr" tabIndex={0} aria-label={t(index ? "ids.settings" : "ids.result")} className="mt-2 max-h-72 overflow-auto rounded-xl bg-ui-highlight p-3 font-mono text-xs">
                {json}
              </pre>
            ) : null
          )}
        </details>
      </div>
    </li>
  );
}

function DownloadSteps({ runId, run, steps }: { runId: string; run: Record<string, unknown>; steps: Record<string, unknown>[] }) {
  const t = useTranslations("portal.runs");
  const { toast } = useToast();
  const download = async () => {
    const json = formatJsonForUi({ run, steps });
    const saved = json && await confirmBrowserExport("workflow_logs_json") && downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), `run-${runId}.json`);
    if (!saved) toast({ tone: "error", title: t("downloadFailed") });
  };
  return <ActionButton size="sm" icon="download" onClick={download}>{t("download")}</ActionButton>;
}

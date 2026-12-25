"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { moveItem } from "../../../../../packages/ui/src/table/list-utils";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import { ActionButton, Blank, Chip, fieldClasses, Icon, Notice } from "../../_kit";
import { useFormat, useIsWide } from "../../_kit/client";
import { ActionError } from "./bits";
import { readCondition } from "./conditions";
import { text, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { AddStep } from "./step-add";
import { StepFlow } from "./step-flow";
import { hasRules } from "./step-form";
import { StepPanel } from "./step-panel";
import { useConditionWords, useWait } from "./step-rules";

const PREFIX = "portal-workflow-template-studio-steps-list";

/** The steps of a workflow, as a list or as a flow. Both open the same panel and share the order being changed. */
export function TemplateSteps({ templateId, steps, runs = [], starts = [], startsKnown = true, view = "list", editable, onOpenStarts }: {
  templateId: string;
  steps: Rec[];
  runs?: Rec[];
  /** What starts the workflow, in words, for the top of the flow. */
  starts?: string[];
  /** False while that is loading, or when this person may not see all of it. */
  startsKnown?: boolean;
  view?: "list" | "flow";
  editable: boolean;
  onOpenStarts?: () => void;
}) {
  const t = useTranslations("portal.templates.steps");
  const flow = useTranslations("portal.templates.flow");
  const rules = useTranslations("portal.templates.rules");
  const names = useWorkflowNames();
  const format = useFormat();
  const say = useConditionWords();
  const wait = useWait();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const wide = useIsWide();
  const ids = steps.map((step) => text(step.id));
  const [order, setOrder] = React.useState<string[] | null>(null);
  const [selected, setSelected] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState<{ at: number | null } | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [runId, setRunId] = React.useState("");
  // Steps added or removed since the order was changed make that order meaningless.
  const pending = order && order.length === ids.length && order.every((id) => ids.includes(id)) && order.some((id, index) => id !== ids[index]) ? order : null;
  const shown = (pending ?? ids).map((id) => steps.find((step) => step.id === id)!);
  const open = shown.find((step) => step.id === (selected ?? (wide ? ids[0] : null))) ?? null;
  useUnsavedChangesGuard({ enabled: true, isSubmitting: saving, hasChanges: Boolean(pending), warningMessage: t("orderUnsaved") });

  const run = useQuery({
    queryKey: ["resource", "workflow_run_steps", runId],
    enabled: Boolean(runId),
    queryFn: async () => (await createUiClient().listResource("workflow_run_steps", { workflow_run_id: runId }, 200, 0, { key: "sequence_order", direction: "asc" })).items ?? [],
  });
  // A run copies its steps when it starts, so a step that was replaced since is found by its place.
  const results = React.useMemo(() => {
    if (!runId || !run.data) return null;
    const found = new Map<string, Rec>();
    for (const step of steps) {
      const match = run.data.find((entry) => entry.workflow_template_step_id === step.id) ?? run.data.find((entry) => entry.sequence_order === step.sequence_order && entry.operation_name === step.operation_name);
      if (match) found.set(text(step.id), match);
    }
    return found;
  }, [runId, run.data, steps]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["resource", "workflow_template_steps", templateId] });
  const move = (id: string, by: number) => {
    const current = pending ?? ids;
    const from = current.indexOf(id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= current.length) return;
    setSelected(id);
    setOrder(moveItem(current, from, to));
  };
  const saveOrder = async () => {
    if (!pending) return;
    setSaving(true);
    setProblem(null);
    try {
      await createUiClient().reorderResource({ resource: "workflow_template_steps", ids: pending });
      await refresh();
      setOrder(null);
      toast({ tone: "success", title: t("orderSaved") });
    } catch (error) {
      setProblem(formatUiError(error, t("orderFailed")));
    } finally {
      setSaving(false);
    }
  };

  const summary = (step: Rec) => {
    const when = text(step.transition_condition);
    const condition = say(readCondition(step.condition_jsonlogic));
    const pause = wait(step.next_operation_delay_seconds);
    const next = text(step.next_operation_name);
    return [
      when === "failure" || (when === "custom" && !condition) ? t(`when.${when}`) : "",
      condition ? flow("onlyIf", { condition }) : "",
      step.manual_action_required === true ? t("needsPerson") : "",
      pause ? flow("wait", { time: pause }) : "",
      next ? t("goesTo", { step: names.step(next) }) : "",
    ].filter(Boolean).join(" · ");
  };
  const panel = open ? (
    <StepPanel
      key={`${open.id}:${open.updated_at}`}
      step={open}
      steps={shown}
      editable={editable}
      position={shown.indexOf(open)}
      run={runId && !run.isPending && !run.error ? { id: runId, step: results?.get(text(open.id)) ?? null } : null}
      onMove={(by) => move(text(open.id), by)}
      onSaved={refresh}
      onRemoved={async () => {
        setSelected(null);
        await refresh();
      }}
    />
  ) : null;

  return (
    <div data-testid={PREFIX}>
      <div className="flex flex-wrap items-center gap-2 border-b border-ui-border px-3 py-2">
        <span className="me-auto ps-1 text-ui-subtle">{t("count", { count: steps.length })}</span>
        {pending ? (
          <>
            <span role="status" className="text-ui-warning-soft-ink">{t("orderUnsaved")}</span>
            <ActionButton size="sm" kind="quiet" disabled={saving} onClick={() => setOrder(null)}>{t("undo")}</ActionButton>
            <ActionButton size="sm" busy={saving} onClick={() => void saveOrder()}>{t("saveOrder")}</ActionButton>
          </>
        ) : null}
        {runs.length && steps.length ? (
          <select aria-label={t("showRun")} className={cn(fieldClasses, "max-w-64 md:min-h-[32px] md:w-auto")} value={runId} onChange={(event) => setRunId(event.target.value)} data-testid={`${PREFIX}-run`}>
            <option value="">{t("showRun")}</option>
            {runs.slice(0, 25).map((entry) => (
              <option key={text(entry.id)} value={text(entry.id)}>{`${format.dateTime(entry.created_at)} · ${names.run(entry.workflow_status).label}`}</option>
            ))}
          </select>
        ) : null}
        {editable && steps.length ? <ActionButton size="sm" icon="plus" onClick={() => setAdding({ at: null })} data-testid={`${PREFIX}-add`}>{t("add")}</ActionButton> : null}
      </div>
      {problem ? <div className="p-3"><ActionError>{problem}</ActionError></div> : null}
      {run.error ? <div className="p-3"><Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void run.refetch()}>{t("retry")}</ActionButton>}>{formatUiError(run.error, t("runFailed"))}</Notice></div> : null}
      {shown.length ? (
        <div className="flex items-stretch">
          <div className="min-w-0 flex-1">
            {steps.some(hasRules) ? <p className="border-b border-ui-border/70 px-4 py-2 text-[13px] text-ui-subtle">{rules("note")}</p> : null}
            {view === "flow" ? (
              <StepFlow
                steps={shown}
                openId={open ? text(open.id) : null}
                results={results}
                starts={starts}
                startsKnown={startsKnown}
                onOpen={setSelected}
                onOpenStarts={() => onOpenStarts?.()}
                onInsert={editable && !pending ? (at) => setAdding({ at }) : null}
              />
            ) : (
              <ol className="divide-y divide-ui-border/70">
                {shown.map((step, index) => {
                  const current = open === step;
                  const state = results?.get(text(step.id));
                  const line = summary(step);
                  return (
                    <li key={text(step.id)}>
                      <button
                        type="button"
                        aria-pressed={current}
                        onClick={() => setSelected(text(step.id))}
                        className={cn(
                          "flex min-h-[56px] w-full items-center gap-3 px-4 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                          current ? "bg-ui-accent-soft/60" : "hover:bg-ui-highlight/50"
                        )}
                      >
                        <span aria-hidden className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ui-highlight font-mono text-xs">{index + 1}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-semibold">{names.step(step.operation_name)}</span>
                          {line ? <span className="block text-[13px] text-ui-subtle">{line}</span> : null}
                        </span>
                        {state ? <Chip tone={names.run(state.step_status).tone}>{names.run(state.step_status).label}</Chip> : step.enabled === true ? null : <Chip>{t("off")}</Chip>}
                        <Icon name="chevronEnd" size={14} className="text-ui-subtle" />
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
          {wide && panel ? (
            <section aria-label={t("panel")} className="w-[380px] shrink-0 border-s border-ui-border-strong p-4">{panel}</section>
          ) : null}
        </div>
      ) : (
        <Blank action={editable ? <ActionButton icon="plus" onClick={() => setAdding({ at: null })} data-testid={`${PREFIX}-add`}>{t("add")}</ActionButton> : null}>{t("none")}</Blank>
      )}
      {!wide && panel ? (
        <Modal open onOpenChange={(next: boolean) => (next ? undefined : setSelected(null))}>
          <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink">
            <div className="flex justify-end">
              <ActionButton kind="quiet" size="sm" aria-label={t("close")} onClick={() => setSelected(null)}><Icon name="x" /></ActionButton>
            </div>
            <ModalTitle className="sr-only">{t("panel")}</ModalTitle>
            {panel}
          </ModalContent>
        </Modal>
      ) : null}
      {adding ? (
        <AddStep
          templateId={templateId}
          ids={ids}
          at={adding.at}
          onClose={() => setAdding(null)}
          onAdded={async (id) => {
            setAdding(null);
            await refresh();
            setSelected(id);
          }}
        />
      ) : null}
    </div>
  );
}

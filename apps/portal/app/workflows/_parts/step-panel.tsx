"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import { ActionButton, ActionLink, Chip, Facts, Field, fieldClasses, Icon } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { ActionError, Dialog } from "./bits";
import { text, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { useActions } from "./step-add";
import { hasRules, readStep, settingsOf, stepPatch, stepProblems, type StepForm } from "./step-form";
import { canUseWorkflowStep } from "./step-rights";
import { StepRules } from "./step-rules";
import { checkSettings, StepSettings, useSettingName, useStepSchema } from "./step-settings";
import { useTook } from "./took";

const PREFIX = "portal-workflow-template-studio-steps-list";

function Fold({ title, open, children, testId }: { title: string; open: boolean; children: React.ReactNode; testId?: string }) {
  return (
    <details open={open} className="group/fold border-t border-ui-border pt-2" data-testid={testId}>
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center rounded font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:min-h-[32px] [&::-webkit-details-marker]:hidden">
        <span className="flex-1">{title}</span>
        <Icon name="chevronDown" size={14} className="text-ui-subtle transition-transform group-open/fold:rotate-180" />
      </summary>
      <div className="pt-1">{children}</div>
    </details>
  );
}

/** One step: what it does, its settings, its rules, and what happened to it in the run being shown. */
export function StepPanel({ step, steps, editable, position, run, onMove, onSaved, onRemoved }: {
  step: Rec;
  steps: Rec[];
  editable: boolean;
  position: number;
  /** The run being shown, and this step in it (null when the run did not reach it). */
  run: { id: string; step: Rec | null } | null;
  onMove: (by: number) => void;
  onSaved: () => Promise<unknown>;
  onRemoved: () => Promise<void>;
}) {
  const t = useTranslations("portal.templates.steps");
  const settingWords = useTranslations("portal.templates.settings");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const settingName = useSettingName();
  const format = useFormat();
  const { scopeType, can } = usePortal();
  const { toast } = useToast();
  const id = text(step.id);
  const [form, setForm] = React.useState(() => readStep(step));
  const [busy, setBusy] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [settingsProblem, setSettingsProblem] = React.useState<string | null>(null);
  const actions = useActions();
  const action = actions.data?.find((row) => row.handler_key === form.handler);
  const schema = useStepSchema(text(action?.config_schema_category));
  const problems = stepProblems(form);
  const patch = stepPatch(step, form);
  const dirty = patch === null || Object.keys(patch).length > 0;
  const locked = !editable || busy;
  useUnsavedChangesGuard({ enabled: true, isSubmitting: busy, hasChanges: dirty, warningMessage: t("unsaved") });
  const set = (change: Partial<StepForm>) => {
    setForm((current) => ({ ...current, ...change }));
    if ("settings" in change || "settingsCode" in change) setSettingsProblem(null);
  };
  const targets = [...new Set([form.next, ...steps.filter((entry) => entry !== step).map((entry) => text(entry.operation_name))])].filter(Boolean);

  const save = async () => {
    if (!patch) return;
    setBusy(true);
    setProblem(null);
    try {
      if (patch.metadata) {
        if (schema.missing) throw new Error(settingWords("unchecked"));
        const wrong = await checkSettings(schema.schemas, settingsOf(form, readStep(step).settings));
        if (wrong) {
          setSettingsProblem(wrong.field ? settingWords("wrong", { name: settingName(wrong.field) }) : settingWords("wrongSomewhere"));
          return;
        }
      }
      await createUiClient().updateResource({ resource: "workflow_template_steps", id, patch });
      toast({ tone: "success", title: t("saved") });
      await onSaved();
    } catch (error) {
      setProblem(formatUiError(error, t("saveFailed")));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await createUiClient().rpc("ui_delete_resource_v1", { p_resource: "workflow_template_steps", p_id: id });
      toast({ tone: "success", title: t("removed") });
      await onRemoved();
    } catch (error) {
      setProblem(formatUiError(error, t("removeFailed")));
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid={`${PREFIX}-panel`}>
      <h2 className="text-base font-semibold">{names.step(step.operation_name)}</h2>
      {run ? <InRun run={run} /> : null}
      <label className="flex min-h-[44px] items-center gap-3 md:min-h-[32px]">
        <input type="checkbox" checked={form.on} disabled={locked} onChange={(event) => set({ on: event.target.checked })} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" />
        {t("on")}
      </label>
      <Fold title={settingWords("title")} open>
        <StepSettings id={id} form={form} set={set} locked={locked} schema={schema} error={settingsProblem} />
      </Fold>
      <Fold title={t("rules")} open={hasRules(step)} testId={`${PREFIX}-rules`}>
        <StepRules id={id} form={form} set={set} locked={locked} targets={targets} problems={problems} />
      </Fold>
      {problem && !removing ? <ActionError>{problem}</ActionError> : null}
      {editable ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-ui-border pt-3">
          <ActionButton busy={busy && !removing} disabled={!dirty || patch === null || (Boolean(patch.metadata) && schema.pending)} onClick={() => void save()} data-testid={`${PREFIX}-save`}>{t("save")}</ActionButton>
          <ActionButton kind="quiet" onClick={() => onMove(-1)} disabled={busy || position === 0}>{t("up")}</ActionButton>
          <ActionButton kind="quiet" onClick={() => onMove(1)} disabled={busy || position === steps.length - 1}>{t("down")}</ActionButton>
          <ActionButton kind="quiet" className="ms-auto text-ui-danger" disabled={busy} onClick={() => setRemoving(true)} data-testid={`${PREFIX}-remove`}>{t("remove")}</ActionButton>
        </div>
      ) : null}
      <details className="border-t border-ui-border pt-1">
        <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-subtle md:min-h-[28px]">{kit("technical")}</summary>
        {editable ? (
          <div className="mb-2 flex flex-col gap-3">
            <Field label={t("ids.operation")} htmlFor={`${id}-operation`} error={problems.includes("operation") ? t("operationMissing") : undefined}>
              <input dir="ltr" className={`${fieldClasses} font-mono`} disabled={locked} value={form.operation} onChange={(event) => set({ operation: event.target.value })} />
            </Field>
            <Field label={t("ids.handler")} htmlFor={`${id}-handler`}>
              <input dir="ltr" className={`${fieldClasses} font-mono`} disabled={locked} value={form.handler} list={`${id}-handlers`} onChange={(event) => set({ handler: event.target.value })} />
            </Field>
            <datalist id={`${id}-handlers`}>{(actions.data ?? []).filter((row) => canUseWorkflowStep(text(row.handler_key), { scopeType, can })).map((row) => <option key={text(row.id) || text(row.handler_key)} value={text(row.handler_key)} />)}</datalist>
          </div>
        ) : null}
        <Facts
          items={[
            ...(editable ? [] : [{ label: t("ids.operation"), value: text(step.operation_name), mono: true }, { label: t("ids.handler"), value: text(step.handler_key), mono: true }]),
            { label: t("ids.step"), value: id, mono: true },
            { label: t("ids.version"), value: text(step.handler_version), mono: true },
            { label: t("ids.changed"), value: format.dateTime(step.updated_at) },
          ].filter((item) => item.value)}
        />
      </details>
      <Dialog
        open={removing}
        onClose={() => {
          setRemoving(false);
          setProblem(null);
        }}
        busy={busy}
        title={t("removeTitle", { step: names.step(step.operation_name) })}
        actions={<ActionButton kind="danger" busy={busy} onClick={() => void remove()} data-testid={`${PREFIX}-remove-confirm`}>{t("remove")}</ActionButton>}
      >
        <p>{t("removeBody")}</p>
        {problem ? <ActionError>{problem}</ActionError> : null}
      </Dialog>
    </div>
  );
}

function InRun({ run }: { run: { id: string; step: Rec | null } }) {
  const t = useTranslations("portal.templates.steps");
  const runs = useTranslations("portal.runs");
  const names = useWorkflowNames();
  const took = useTook();
  const { href } = usePortal();
  const { step } = run;
  const state = step ? names.run(step.step_status) : null;
  const error = text(step?.last_error);
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-ui-highlight/60 p-3" data-testid={`${PREFIX}-in-run`}>
      <div className="flex flex-wrap items-center gap-2">
        {state ? <Chip tone={state.tone}>{state.label}</Chip> : <span className="text-ui-muted">{t("notInRun")}</span>}
        {step ? <span className="text-ui-subtle">{took(step.started_at, step.completed_at)}</span> : null}
        <ActionLink kind="quiet" size="sm" className="ms-auto" href={href(`/workflows/runs/${encodeURIComponent(run.id)}`)}>{runs("open")}</ActionLink>
      </div>
      {error ? <p className="break-words text-[13px] text-ui-danger"><bdi>{error}</bdi></p> : null}
    </div>
  );
}

"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { listAllResources } from "../../../../../packages/ui/src/resource-list-utils";
import { moveItem } from "../../../../../packages/ui/src/table/list-utils";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import { ActionButton, Blank, Chip, Facts, Field, fieldClasses, Icon, Notice } from "../../_kit";
import { useFormat, useIsWide } from "../../_kit/client";
import { ActionError, Dialog, Loading } from "./bits";
import { text, type Rec } from "./data";
import { useWorkflowNames } from "./names";

const PREFIX = "portal-workflow-template-studio-steps-list";
const TRANSITIONS = ["success", "failure", "always", "custom"];

export type StepForm = { when: string; next: string; wait: string; person: boolean; on: boolean };

export const readStep = (step: Rec): StepForm => ({
  when: text(step.transition_condition),
  next: text(step.next_operation_name),
  wait: step.next_operation_delay_seconds === null || step.next_operation_delay_seconds === undefined ? "" : String(step.next_operation_delay_seconds),
  person: step.manual_action_required === true,
  on: step.enabled === true,
});

/** Only what changed is sent, so a change made elsewhere at the same time is not undone. Null when the wait is not a whole number. */
export function stepPatch(step: Rec, form: StepForm): Rec | null {
  const wait = form.wait.trim();
  if (wait && !/^\d{1,9}$/.test(wait)) return null;
  const before = readStep(step);
  const patch: Rec = {};
  if (form.when !== before.when) patch.transition_condition = form.when;
  if (form.next !== before.next) patch.next_operation_name = form.next || null;
  if (wait !== before.wait) patch.next_operation_delay_seconds = wait ? Number(wait) : null;
  if (form.person !== before.person) patch.manual_action_required = form.person;
  if (form.on !== before.on) patch.enabled = form.on;
  return patch;
}

export function TemplateSteps({ templateId, steps, editable, onMore }: {
  templateId: string;
  steps: Rec[];
  editable: boolean;
  /** Opens the step in the flow view, where its conditions and settings are edited. */
  onMore: (stepId: string) => void;
}) {
  const t = useTranslations("portal.templates.steps");
  const names = useWorkflowNames();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const wide = useIsWide();
  const ids = steps.map((step) => text(step.id));
  const [order, setOrder] = React.useState<string[] | null>(null);
  const [selected, setSelected] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  // Steps added or removed since the order was changed make that order meaningless.
  const pending = order && order.length === ids.length && order.every((id) => ids.includes(id)) && order.some((id, index) => id !== ids[index]) ? order : null;
  const shown = (pending ?? ids).map((id) => steps.find((step) => step.id === id)!);
  const open = shown.find((step) => step.id === (selected ?? (wide ? ids[0] : null))) ?? null;
  useUnsavedChangesGuard({ enabled: true, isSubmitting: saving, hasChanges: Boolean(pending), warningMessage: t("orderUnsaved") });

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
    const next = text(step.next_operation_name);
    return [
      t.has(`when.${text(step.transition_condition)}`) ? t(`when.${text(step.transition_condition)}`) : text(step.transition_condition),
      step.manual_action_required === true ? t("needsPerson") : "",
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
      onMove={(by) => move(text(open.id), by)}
      onMore={() => onMore(text(open.id))}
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
        <span className="me-auto text-ui-subtle">{t("count", { count: steps.length })}</span>
        {pending ? (
          <>
            <span role="status" className="text-ui-warning-soft-ink">{t("orderUnsaved")}</span>
            <ActionButton size="sm" kind="quiet" disabled={saving} onClick={() => setOrder(null)}>{t("undo")}</ActionButton>
            <ActionButton size="sm" busy={saving} onClick={() => void saveOrder()}>{t("saveOrder")}</ActionButton>
          </>
        ) : null}
        {editable ? <ActionButton size="sm" icon="plus" onClick={() => setAdding(true)} data-testid={`${PREFIX}-add`}>{t("add")}</ActionButton> : null}
      </div>
      {problem ? <div className="p-3"><ActionError>{problem}</ActionError></div> : null}
      {shown.length ? (
        <div className="flex items-stretch">
          <ol className="min-w-0 flex-1 divide-y divide-ui-border/70">
            {shown.map((step, index) => {
              const current = open === step;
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
                      <span className="block text-[13px] text-ui-subtle">{summary(step)}</span>
                    </span>
                    {step.enabled === true ? null : <Chip>{t("off")}</Chip>}
                    <Icon name="chevronEnd" size={14} className="text-ui-subtle" />
                  </button>
                </li>
              );
            })}
          </ol>
          {wide && panel ? (
            <section aria-label={t("panel")} className="w-[360px] shrink-0 border-s border-ui-border-strong p-4">{panel}</section>
          ) : null}
        </div>
      ) : (
        <Blank action={editable ? <ActionButton icon="plus" onClick={() => setAdding(true)}>{t("add")}</ActionButton> : null}>{t("none")}</Blank>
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
          onClose={() => setAdding(false)}
          onAdded={async (id) => {
            setAdding(false);
            await refresh();
            setSelected(id);
          }}
        />
      ) : null}
    </div>
  );
}

function StepPanel({ step, steps, editable, position, onMove, onMore, onSaved, onRemoved }: {
  step: Rec;
  steps: Rec[];
  editable: boolean;
  position: number;
  onMove: (by: number) => void;
  onMore: () => void;
  onSaved: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const t = useTranslations("portal.templates.steps");
  const kit = useTranslations("portal.kit.page");
  const names = useWorkflowNames();
  const format = useFormat();
  const { toast } = useToast();
  const id = text(step.id);
  const [form, setForm] = React.useState(() => readStep(step));
  const [busy, setBusy] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const patch = stepPatch(step, form);
  const dirty = patch === null || Object.keys(patch).length > 0;
  const locked = !editable || busy;
  useUnsavedChangesGuard({ enabled: true, isSubmitting: busy, hasChanges: dirty, warningMessage: t("unsaved") });
  const set = <K extends keyof StepForm>(key: K, value: StepForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const targets = [...new Set([form.next, ...steps.filter((entry) => entry !== step).map((entry) => text(entry.operation_name))])].filter(Boolean);

  const save = async () => {
    if (!patch) return;
    setBusy(true);
    setProblem(null);
    try {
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
  const check = (key: "on" | "person", label: string) => (
    <label className="flex min-h-[44px] items-center gap-3 md:min-h-[32px]">
      <input type="checkbox" checked={form[key]} disabled={locked} onChange={(event) => set(key, event.target.checked)} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" />
      {label}
    </label>
  );

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">{names.step(step.operation_name)}</h2>
      <Field label={t("runs")} htmlFor={`${id}-when`}>
        <select className={fieldClasses} value={form.when} disabled={locked} onChange={(event) => set("when", event.target.value)}>
          {[...new Set([form.when, ...TRANSITIONS])].filter(Boolean).map((value) => (
            <option key={value} value={value}>{t.has(`when.${value}`) ? t(`when.${value}`) : value}</option>
          ))}
        </select>
      </Field>
      <Field label={t("next")} htmlFor={`${id}-next`}>
        <select className={fieldClasses} value={form.next} disabled={locked} onChange={(event) => set("next", event.target.value)}>
          <option value="">{t("nextInList")}</option>
          {targets.map((value) => <option key={value} value={value}>{names.step(value)}</option>)}
        </select>
      </Field>
      <Field label={t("wait")} optional={t("seconds")} htmlFor={`${id}-wait`} error={patch === null ? t("waitInvalid") : undefined}>
        <input className={fieldClasses} inputMode="numeric" value={form.wait} disabled={locked} onChange={(event) => set("wait", event.target.value)} />
      </Field>
      <div>
        {check("on", t("on"))}
        {check("person", t("person"))}
      </div>
      {problem && !removing ? <ActionError>{problem}</ActionError> : null}
      {editable ? (
        <>
          <div className="flex flex-wrap gap-2">
            <ActionButton busy={busy && !removing} disabled={!dirty || patch === null} onClick={() => void save()} data-testid={`${PREFIX}-save`}>{t("save")}</ActionButton>
            <ActionButton kind="quiet" onClick={() => onMove(-1)} disabled={busy || position === 0}>{t("up")}</ActionButton>
            <ActionButton kind="quiet" onClick={() => onMove(1)} disabled={busy || position === steps.length - 1}>{t("down")}</ActionButton>
          </div>
          <div className="flex flex-wrap gap-2 border-t border-ui-border pt-3">
            <ActionButton kind="quiet" size="sm" icon="settings" onClick={onMore}>{t("more")}</ActionButton>
            <ActionButton kind="quiet" size="sm" className="text-ui-danger" onClick={() => setRemoving(true)} data-testid={`${PREFIX}-remove`}>{t("remove")}</ActionButton>
          </div>
        </>
      ) : null}
      <details>
        <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-subtle md:min-h-[28px]">{kit("technical")}</summary>
        <Facts
          items={[
            { label: t("ids.step"), value: id, mono: true },
            { label: t("ids.operation"), value: text(step.operation_name), mono: true },
            { label: t("ids.handler"), value: [text(step.handler_key), text(step.handler_version)].filter(Boolean).join(" "), mono: true },
            { label: t("ids.priority"), value: String(step.next_operation_priority ?? ""), mono: true },
            { label: t("ids.changed"), value: format.dateTime(step.updated_at) },
          ].filter((item) => item.value)}
        />
        {[step.condition_jsonlogic, step.metadata].map((value, index) =>
          value && Object.keys(value as object).length ? (
            <pre key={index} dir="ltr" tabIndex={0} aria-label={t(index ? "ids.settings" : "ids.condition")} className="mt-2 max-h-60 overflow-auto rounded-xl bg-ui-highlight p-3 font-mono text-xs">
              {JSON.stringify(value, null, 2)}
            </pre>
          ) : null
        )}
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

function AddStep({ templateId, onClose, onAdded }: { templateId: string; onClose: () => void; onAdded: (id: string) => Promise<void> }) {
  const t = useTranslations("portal.templates.steps");
  const locale = useLocale();
  const names = useWorkflowNames();
  const [q, setQ] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const library = useQuery({
    queryKey: ["portal-operations"],
    staleTime: 5 * 60_000,
    queryFn: async () => (await listAllResources(createUiClient(), "operation_handlers", { is_active: true }, 200, { key: "handler_key", direction: "asc" })).items ?? [],
  });
  const rows = [...new Map((library.data ?? []).map((row) => [text(row.handler_key), row])).entries()]
    .map(([key, row]) => ({ key, label: names.step(key), about: locale.startsWith("ar") ? "" : text(row.ui_description) || text(row.notes) }))
    .filter((row) => row.key && `${row.key} ${row.label} ${row.about}`.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase()))
    .sort((a, b) => a.label.localeCompare(b.label, locale));

  const add = async (key: string) => {
    setBusy(key);
    setProblem(null);
    try {
      const result = await createUiClient().createWorkflowTemplateStep({
        workflowTemplateId: templateId,
        step: { operation_name: key, handler_key: key, transition_condition: "success", enabled: true, manual_action_required: false },
      });
      const id = result?.workflow_template_step_id?.trim();
      if (!id) throw new Error(t("addFailed"));
      await onAdded(id);
    } catch (error) {
      setProblem(formatUiError(error, t("addFailed")));
      setBusy(null);
    }
  };

  return (
    <Dialog open onClose={onClose} busy={busy !== null} title={t("add")} testId={`${PREFIX}-add-dialog`}>
      <p className="text-ui-subtle">{t("addHint")}</p>
      <Field label={t("find")} htmlFor="find-step">
        <input type="search" autoFocus className={fieldClasses} value={q} onChange={(event) => setQ(event.target.value)} />
      </Field>
      {problem ? <ActionError>{problem}</ActionError> : null}
      {library.isPending ? (
        <Loading />
      ) : library.error ? (
        <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void library.refetch()}>{t("retry")}</ActionButton>}>
          {formatUiError(library.error, t("libraryFailed"))}
        </Notice>
      ) : rows.length ? (
        <ul className="max-h-72 divide-y divide-ui-border/70 overflow-y-auto rounded-xl border border-ui-border">
          {rows.map((row) => (
            <li key={row.key}>
              <button
                type="button"
                disabled={busy !== null}
                aria-busy={busy === row.key || undefined}
                onClick={() => void add(row.key)}
                className="block min-h-[44px] w-full px-3 py-2 text-start hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent disabled:opacity-60"
              >
                <span className="block font-medium">{row.label}</span>
                {row.about ? <span className="line-clamp-2 text-[13px] text-ui-subtle">{row.about}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">{t("noSuchStep")}</p>
      )}
    </Dialog>
  );
}

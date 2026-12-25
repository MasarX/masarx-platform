"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import type { WorkflowScheduleTemplateGuide } from "../../../../../packages/ui/src/workflow-schedule-template-guide";
import {
  updateWorkflowTriggerContextPatchText,
  useWorkflowTriggerContextLookups,
} from "../../../../../packages/ui/src/workflow-trigger-context-patch-controls";
import { ActionButton, ActionLink, Blank, Card, Chip, Facts, Field, fieldClasses, Icon, Notice, type IconName } from "../../_kit";
import { useFormat, useIsWide, usePortal } from "../../_kit/client";
import { ActionError, Dialog, Failed, Loading } from "./bits";
import { text, useWorkflows, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { useSay } from "./say";
import { asCode, parseObject } from "./step-form";
import { useTemplateWords } from "./template-list";
import { clock, readSchedule, UNIT_SECONDS, WEEK, writeSchedule, zoneChoices, zoneKey, zoneLabel, type ScheduleForm } from "./trigger-model";

const PREFIX = "portal-workflow-template-studio-triggers";
type Kind = "schedule" | "after" | "then" | "message";
type Item = { kind: Kind; id: string; row: Rec };
type Source = { data?: Rec[]; isPending: boolean; error: unknown; refetch: () => unknown };

const KIND_ICON: Record<Kind, IconName> = { schedule: "clock", after: "workflow", then: "workflow", message: "plug" };
const TEST: Record<Kind, string> = { schedule: "schedules", after: "workflow-runs", then: "workflow-runs", message: "messages" };
const isOn = (row: Rec) => row.enabled === true;
const statusesOf = (row: Rec) => (Array.isArray(row.source_statuses) ? row.source_statuses.map(text).filter(Boolean) : []);

/** What starts a workflow, as sentences. */
export function useStartWords() {
  const t = useTranslations("portal.templates.starts");
  const names = useWorkflowNames();
  const format = useSay();
  const workflows = useWorkflows();
  const { timeZone } = usePortal();
  const workflow = (id: unknown) => {
    const row = workflows.data?.find((entry) => entry.id === id);
    return row ? names.workflow(row.name) : t("anotherWorkflow");
  };
  const day = (value: number) => format.utc(Date.UTC(2023, 0, 1 + value), { weekday: "long" });
  const locale = useLocale();
  const zone = React.useCallback((value: string) => (t.has(`zones.${zoneKey(value)}`) ? t(`zones.${zoneKey(value)}`) : zoneLabel(value, locale)), [t, locale]);
  const schedule = (value: unknown) => {
    const form = readSchedule(value, timeZone);
    const seconds = Number(form.every) * UNIT_SECONDS[form.unit];
    if (form.kind === "interval") return seconds > 0 ? t(`every.${form.unit}`, { count: Number(form.every) }) : t("noTime");
    const at = clock((value as Rec | null)?.at_time ?? form.at);
    if (!at) return t("noTime");
    const [hour, minute] = at.split(":").map(Number);
    const time = format.utc(Date.UTC(2023, 0, 1, hour, minute), { hour: "numeric", minute: "2-digit", hour12: true });
    const place = form.zone === timeZone ? "" : ` (${zone(form.zone)})`;
    const line = form.kind === "daily" || form.days.length === 7 ? t("daily", { time }) : t("weekly", { days: format.list(form.days.map(day)), time });
    return line + place;
  };
  const sentence = (item: Item) => {
    if (item.kind === "schedule") return schedule(item.row.schedule);
    if (item.kind === "message") return t("message", { source: text(item.row.name) || text(item.row.source_identifier) });
    const how = [...new Set(statusesOf(item.row).map((status) => names.run(status).label))];
    const plain = !how.length || how.join() === names.run("completed").label;
    const name = workflow(item.kind === "after" ? item.row.source_workflow_template_id : item.row.target_workflow_template_id);
    return plain ? t(item.kind, { name }) : t(`${item.kind}With`, { name, status: format.list(how, "disjunction") });
  };
  return { sentence, schedule, day, zone, workflow };
}

export function StartsWhen({ templateId, active, guide, schedules, incoming, outgoing, messages, messagesBlocked }: {
  templateId: string;
  /** A workflow that is off cannot be started from its schedule. */
  active: boolean;
  guide: WorkflowScheduleTemplateGuide | null;
  schedules: Source;
  incoming: Source;
  outgoing: Source;
  messages: Source;
  messagesBlocked: boolean;
}) {
  const t = useTranslations("portal.templates.starts");
  const wide = useIsWide();
  const { can, href } = usePortal();
  const queryClient = useQueryClient();
  const [openKey, setOpenKey] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<{ kind: Exclude<Kind, "message">; item: Item | null } | null>(null);
  const write = can("workflow_runs.write");
  const items = (kind: Kind, source: Source): Item[] => (source.data ?? []).map((row) => ({ kind, id: text(row.id), row }));
  const starts = [...items("schedule", schedules), ...items("after", incoming), ...(messagesBlocked ? [] : items("message", messages))];
  const follows = items("then", outgoing);
  const open = [...starts, ...follows].find((item) => `${item.kind}:${item.id}` === openKey) ?? null;
  const refresh = () =>
    Promise.all(
      ["workflow_schedule_triggers", "workflow_run_triggers_in", "workflow_run_triggers_out"].map((key) => queryClient.invalidateQueries({ queryKey: ["resource", key, templateId] }))
    );
  const add = (kind: Exclude<Kind, "message">) => {
    setOpenKey(null);
    setForm({ kind, item: null });
  };
  const close = () => {
    setForm(null);
    setOpenKey(null);
  };
  const failed = schedules.error ?? incoming.error;
  const loading = schedules.isPending || incoming.isPending;

  const rows = (list: Item[]) => (
    <ul className="divide-y divide-ui-border/70">
      {list.map((item) => (
        <TriggerRow key={`${item.kind}:${item.id}`} item={item} current={open === item && !form} onOpen={() => {
          setForm(null);
          setOpenKey(`${item.kind}:${item.id}`);
        }} />
      ))}
    </ul>
  );
  const panel = form ? (
    form.kind === "schedule" ? (
      <ScheduleEditor key={form.item?.id ?? "new"} templateId={templateId} item={form.item} guide={guide} onClose={() => setForm(null)} onSaved={async (id) => {
        await refresh();
        setForm(null);
        setOpenKey(`schedule:${id}`);
      }} />
    ) : (
      <LinkEditor key={`${form.kind}:${form.item?.id ?? "new"}`} templateId={templateId} kind={form.kind} item={form.item} onClose={() => setForm(null)} onSaved={async (id) => {
        await refresh();
        const kind = form.kind;
        setForm(null);
        setOpenKey(`${kind}:${id}`);
      }} />
    )
  ) : open ? (
    <TriggerPanel key={`${open.kind}:${open.id}`} item={open} active={active} write={write} onEdit={() => open.kind !== "message" && setForm({ kind: open.kind, item: open })} onChanged={refresh} onRemoved={async () => {
      setOpenKey(null);
      await refresh();
    }} />
  ) : null;

  return (
    <div className="grid items-start gap-4 min-[1200px]:has-[>aside]:grid-cols-[minmax(0,1fr)_380px]" data-testid={`${PREFIX}-ready`}>
      <div className="flex min-w-0 flex-col gap-4">
        <Card
          flush
          title={t("title")}
          actions={write ? (
            <div className="flex flex-wrap gap-2 max-md:w-full max-md:[&>*]:flex-1">
              <ActionButton size="sm" icon="plus" onClick={() => add("schedule")} data-testid={`${PREFIX}-schedules-new`}>{t("addSchedule")}</ActionButton>
              <ActionButton size="sm" icon="plus" onClick={() => add("after")} data-testid={`${PREFIX}-workflow-runs-incoming-new`}>{t("addAfter")}</ActionButton>
            </div>
          ) : null}
        >
          {failed ? (
            <Failed error={failed} message={t("failed")} onRetry={() => { void schedules.refetch(); void incoming.refetch(); }} />
          ) : loading ? (
            <div className="px-4 pb-4"><Loading rows={3} /></div>
          ) : starts.length ? rows(starts) : (
            <Blank>{t("none")}</Blank>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-ui-border/70 px-4 py-1 text-[13px] text-ui-subtle">
            {messagesBlocked ? <span className="py-2">{t("messagesBlocked")}</span> : messages.isPending ? <span role="status" className="py-2">{t("messagesLoading")}</span> : messages.error ? (
              <>
                <span role="alert" className="text-ui-danger">{t("messagesFailed")}</span>
                <ActionButton kind="quiet" size="sm" onClick={() => void messages.refetch()}>{t("retry")}</ActionButton>
              </>
            ) : (
              <>
                <span className="me-auto py-2">{t("messagesHint")}</span>
                <ActionLink kind="quiet" size="sm" href={href("/resources/webhook_sources")}>{t("allSources")}</ActionLink>
              </>
            )}
          </div>
        </Card>
        <Card
          flush
          title={t("thenTitle")}
          actions={write ? <ActionButton size="sm" icon="plus" className="max-md:w-full" onClick={() => add("then")} data-testid={`${PREFIX}-workflow-runs-outgoing-new`}>{t("addThen")}</ActionButton> : null}
        >
          {outgoing.error ? (
            <Failed error={outgoing.error} message={t("failed")} onRetry={() => void outgoing.refetch()} />
          ) : outgoing.isPending ? (
            <div className="px-4 pb-4"><Loading rows={2} /></div>
          ) : follows.length ? rows(follows) : (
            <p className="px-4 pb-4 text-ui-muted">{t("noneThen")}</p>
          )}
        </Card>
      </div>
      {panel ? (
        wide ? (
          <aside aria-label={t("panel")} className="rounded-2xl border border-ui-border-strong bg-ui-surface p-4">{panel}</aside>
        ) : (
          <Modal open onOpenChange={(next: boolean) => (next ? undefined : close())}>
            <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink">
              <div className="flex justify-end"><ActionButton kind="quiet" size="sm" aria-label={t("close")} onClick={close}><Icon name="x" /></ActionButton></div>
              <ModalTitle className="sr-only">{t("panel")}</ModalTitle>
              {panel}
            </ModalContent>
          </Modal>
        )
      ) : null}
    </div>
  );
}

function TriggerRow({ item, current, onOpen }: { item: Item; current: boolean; onOpen: () => void }) {
  const t = useTranslations("portal.templates.starts");
  const words = useStartWords();
  const format = useFormat();
  const next = item.kind === "schedule" && isOn(item.row) ? format.dateTime(item.row.next_run_at) : "";
  const sub = [text(item.row.notes), next ? t("nextRun", { time: next }) : ""].filter(Boolean).join(" · ");
  const failed = Boolean(text(item.row.last_error));
  return (
    <li data-testid={`${PREFIX}-${TEST[item.kind]}-row-${item.id}`}>
      <button
        type="button"
        aria-pressed={current}
        onClick={onOpen}
        className={cn(
          "flex min-h-[56px] w-full items-center gap-3 px-4 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
          current ? "bg-ui-accent-soft/60" : "hover:bg-ui-highlight/50"
        )}
      >
        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ui-highlight"><Icon name={KIND_ICON[item.kind]} /></span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{words.sentence(item)}</span>
          {sub ? <span className="block text-[13px] text-ui-subtle">{sub}</span> : null}
        </span>
        {failed ? <Chip tone="danger">{t("lastFailed")}</Chip> : item.kind === "message" ? null : <Chip tone={isOn(item.row) ? "success" : "neutral"}>{t(isOn(item.row) ? "on" : "off")}</Chip>}
        <Icon name="chevronEnd" size={14} className="text-ui-subtle" />
      </button>
    </li>
  );
}

function TriggerPanel({ item, active, write, onEdit, onChanged, onRemoved }: {
  item: Item;
  active: boolean;
  write: boolean;
  onEdit: () => void;
  onChanged: () => Promise<unknown>;
  onRemoved: () => Promise<void>;
}) {
  const t = useTranslations("portal.templates.starts");
  const kit = useTranslations("portal.kit.page");
  const words = useStartWords();
  const format = useFormat();
  const router = useRouter();
  const { href } = usePortal();
  const { toast } = useToast();
  const [busy, setBusy] = React.useState<"run" | "switch" | "remove" | null>(null);
  const [removing, setRemoving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const { kind, id, row } = item;
  const on = isOn(row);
  const link = kind === "after" ? text(row.source_workflow_template_id) : kind === "then" ? text(row.target_workflow_template_id) : "";
  const act = async (name: "run" | "switch" | "remove", fallback: string, work: () => Promise<void>) => {
    setBusy(name);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(formatUiError(error, fallback));
    } finally {
      setBusy(null);
    }
  };
  const runNow = () =>
    act("run", t("runFailed"), async () => {
      const result = await createUiClient().runWorkflowScheduleTrigger(id);
      const run = text(result?.workflow_run_id);
      if (!run) throw new Error(t("runFailed"));
      toast({ tone: "success", title: t("runStarted") });
      router.push(href(`/workflows/runs/${encodeURIComponent(run)}`));
    });
  const flip = () =>
    act("switch", t("saveFailed"), async () => {
      const ui = createUiClient();
      if (kind === "schedule") await ui.updateResource({ resource: "workflow_schedule_triggers", id, patch: { enabled: !on } });
      else if ((await ui.updateWorkflowRunTrigger({ workflowRunTriggerId: id, enabled: !on }))?.workflow_run_trigger_id !== id) throw new Error(t("saveFailed"));
      toast({ tone: "success", title: t(on ? "turnedOff" : "turnedOn") });
      await onChanged();
    });
  const remove = () =>
    act("remove", t("removeFailed"), async () => {
      const ui = createUiClient();
      if (kind === "schedule") await ui.rpc("ui_delete_resource_v1", { p_resource: "workflow_schedule_triggers", p_id: id });
      else if ((await ui.deleteWorkflowRunTrigger(id))?.workflow_run_trigger_id !== id) throw new Error(t("removeFailed"));
      toast({ tone: "success", title: t("removed") });
      await onRemoved();
    });

  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{words.sentence(item)}</h2>
      {text(row.notes) ? <p className="text-ui-muted"><bdi>{text(row.notes)}</bdi></p> : null}
      {kind === "schedule" ? (
        <Facts
          items={[
            { label: t("facts.next"), value: on ? format.dateTime(row.next_run_at) : t("off") },
            { label: t("facts.last"), value: format.dateTime(row.last_run_at) },
          ].filter((entry) => entry.value)}
        />
      ) : null}
      {text(row.last_error) ? <Notice tone="danger">{t("lastError")} <bdi>{text(row.last_error)}</bdi></Notice> : null}
      {problem && !removing ? <ActionError>{problem}</ActionError> : null}
      <div className="flex flex-wrap gap-2">
        {kind === "message" ? (
          <>
            <ActionLink kind="line" href={href(`/resources/webhook_sources?id=${encodeURIComponent(id)}`)}>{t("openSource")}</ActionLink>
            <ActionLink kind="line" href={href(`/settings/request?category=webhook_ingest_policy&scope_type=source&scope_id=${encodeURIComponent(id)}`)}>{t("changeWorkflow")}</ActionLink>
          </>
        ) : null}
        {write && kind !== "message" ? <ActionButton icon="edit" disabled={busy !== null} onClick={onEdit} data-testid={`${PREFIX}-${TEST[kind]}-edit-${id}`}>{t("edit")}</ActionButton> : null}
        {write && kind === "schedule" ? <ActionButton busy={busy === "run"} disabled={busy !== null || !active} onClick={() => void runNow()} data-testid={`${PREFIX}-schedules-run-${id}`}>{t("runNow")}</ActionButton> : null}
        {write && kind !== "message" ? <ActionButton kind="quiet" busy={busy === "switch"} disabled={busy !== null} onClick={() => void flip()} data-testid={`${PREFIX}-${TEST[kind]}-toggle-${id}`}>{t(on ? "turnOff" : "turnOn")}</ActionButton> : null}
        {link ? <ActionLink kind="quiet" href={href(`/workflows/templates/${encodeURIComponent(link)}`)}>{t("openWorkflow")}</ActionLink> : null}
        {text(row.last_run_id) ? <ActionLink kind="quiet" href={href(`/workflows/runs/${encodeURIComponent(text(row.last_run_id))}`)}>{t("openLastRun")}</ActionLink> : null}
        {write && kind !== "message" ? <ActionButton kind="quiet" className="text-ui-danger" disabled={busy !== null} onClick={() => setRemoving(true)} data-testid={`${PREFIX}-${TEST[kind]}-delete-${id}`}>{t("remove")}</ActionButton> : null}
      </div>
      {write && kind === "schedule" && !active ? <p className="text-[13px] text-ui-subtle">{t("runNeedsOn")}</p> : null}
      {kind === "message" ? null : (
        <details className="border-t border-ui-border pt-1">
          <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-subtle md:min-h-[28px]">{kit("technical")}</summary>
          <Facts items={[{ label: t("facts.id"), value: id, mono: true }]} />
          <pre dir="ltr" tabIndex={0} aria-label={t("details")} className="mt-2 max-h-60 overflow-auto rounded-xl bg-ui-highlight p-3 font-mono text-xs">{asCode(row.context_patch)}</pre>
        </details>
      )}
      <Dialog
        open={removing}
        onClose={() => {
          setRemoving(false);
          setProblem(null);
        }}
        busy={busy === "remove"}
        title={t("removeTitle")}
        actions={<ActionButton kind="danger" busy={busy === "remove"} onClick={() => void remove()} data-testid={`${PREFIX}-${TEST[kind]}-delete-confirm`}>{t("remove")}</ActionButton>}
      >
        <p>{t("removeBody", { what: words.sentence(item) })}</p>
        {problem ? <ActionError>{problem}</ActionError> : null}
      </Dialog>
    </div>
  );
}

/** Saves one form: busy, what went wrong, and the question before leaving with changes. */
function useSaving(changed: boolean) {
  const t = useTranslations("portal.templates.starts");
  const { toast } = useToast();
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  useUnsavedChangesGuard({ enabled: true, isSubmitting: busy, hasChanges: changed, warningMessage: t("unsaved") });
  const save = async (work: () => Promise<string>, done: (id: string) => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      const id = await work();
      toast({ tone: "success", title: t("saved") });
      await done(id);
    } catch (error) {
      setProblem(formatUiError(error, t("saveFailed")));
      setBusy(false);
    }
  };
  return { busy, problem, save };
}

function EditorFrame({ title, testId, submitTestId, busy, problem, ready, onClose, onSave, children }: {
  title: string;
  testId: string;
  submitTestId: string;
  busy: boolean;
  problem: string | null;
  ready: boolean;
  onClose: () => void;
  onSave: () => void;
  children: React.ReactNode;
}) {
  const t = useTranslations("portal.templates.starts");
  const top = React.useRef<HTMLHeadingElement>(null);
  // The form opens beside the list, so the keyboard has to be taken there.
  React.useEffect(() => top.current?.focus(), []);
  return (
    <form
      className="flex flex-col gap-4"
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) onClose();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onSave();
      }}
    >
      <h2 ref={top} tabIndex={-1} className="text-base font-semibold focus:outline-none">{title}</h2>
      {children}
      {problem ? <ActionError>{problem}</ActionError> : null}
      <div className="flex flex-wrap gap-2 border-t border-ui-border pt-3 max-md:[&>*]:flex-1">
        <ActionButton type="submit" busy={busy} disabled={!ready} data-testid={submitTestId}>{t("save")}</ActionButton>
        <ActionButton kind="quiet" disabled={busy} onClick={onClose}>{t("cancel")}</ActionButton>
      </div>
    </form>
  );
}

/** What the run is given when it starts. The three common details are lists; anything else is code. */
function RunDetails({ id, code, onChange, disabled, testId }: { id: string; code: string; onChange: (code: string) => void; disabled: boolean; testId: string }) {
  const t = useTranslations("portal.templates.starts");
  const { can } = usePortal();
  const lookups = useWorkflowTriggerContextLookups(true, can("lookups.read"));
  const parsed = parseObject(code);
  const pick = (key: string, label: string, options: { value: string; label: string }[], refused: boolean) => {
    const value = text(parsed?.[key]);
    return (
      <Field label={label} optional={t("optional")} htmlFor={`${id}-${key}`} hint={refused ? t("refused") : undefined}>
        <select className={fieldClasses} value={value} disabled={disabled || lookups.loading || refused || !parsed} onChange={(event) => onChange(updateWorkflowTriggerContextPatchText(code, key, event.target.value))}>
          <option value="">{lookups.loading ? t("loading") : t("any")}</option>
          {value && !options.some((option) => option.value === value) ? <option value={value}>{t("notListed")}</option> : null}
          {options.map((option) => <option key={option.value} value={option.value}>{key === "service_type" && t.has(`services.${option.value}`) ? t(`services.${option.value}`) : option.label}</option>)}
        </select>
      </Field>
    );
  };
  return (
    <>
      {pick("client_id", t("client"), lookups.clients, lookups.refused.includes("clients"))}
      {pick("sender_id", t("sender"), lookups.senders, lookups.refused.includes("senders"))}
      {pick("service_type", t("service"), lookups.serviceTypes, lookups.refused.includes("serviceTypes"))}
      {lookups.error ? <Notice tone="danger" role="alert" actions={lookups.retry ? <ActionButton size="sm" onClick={lookups.retry}>{t("retry")}</ActionButton> : null}>{t("listsFailed")}</Notice> : null}
      <details open={parsed ? undefined : true} data-testid={`${testId}-more`}>
        <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-muted md:min-h-[28px]">{t("asCode")}</summary>
        <Field label={t("details")} htmlFor={`${id}-code`} error={parsed ? undefined : t("codeWrong")} className="mt-1">
          <textarea dir="ltr" rows={6} spellCheck={false} disabled={disabled} className={`${fieldClasses} py-2 font-mono md:text-xs`} value={code} onChange={(event) => onChange(event.target.value)} data-testid={testId} />
        </Field>
      </details>
    </>
  );
}

function NotesAndSwitch({ id, notes, on, disabled, onNotes, onSwitch, testId }: { id: string; notes: string; on: boolean; disabled: boolean; onNotes: (value: string) => void; onSwitch: (value: boolean) => void; testId: string }) {
  const t = useTranslations("portal.templates.starts");
  return (
    <>
      <Field label={t("notes")} optional={t("optional")} htmlFor={`${id}-notes`}>
        <input className={fieldClasses} value={notes} disabled={disabled} onChange={(event) => onNotes(event.target.value)} data-testid={`${testId}-notes`} />
      </Field>
      <label className="flex min-h-[44px] items-center gap-3 md:min-h-[32px]">
        <input type="checkbox" checked={on} disabled={disabled} onChange={(event) => onSwitch(event.target.checked)} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" data-testid={`${testId}-enabled`} />
        {t("turnedOnHere")}
      </label>
    </>
  );
}

function ScheduleEditor({ templateId, item, guide, onClose, onSaved }: { templateId: string; item: Item | null; guide: WorkflowScheduleTemplateGuide | null; onClose: () => void; onSaved: (id: string) => Promise<void> }) {
  const t = useTranslations("portal.templates.starts");
  const words = useStartWords();
  const { timeZone } = usePortal();
  const id = React.useId();
  const testId = `${PREFIX}-schedules-editor`;
  const [start] = React.useState(() => ({ form: readSchedule(item?.row.schedule, timeZone), notes: text(item?.row.notes), on: item ? isOn(item.row) : true, code: asCode(item?.row.context_patch) }));
  const [form, setForm] = React.useState<ScheduleForm>(start.form);
  const [notes, setNotes] = React.useState(start.notes);
  const [on, setOn] = React.useState(start.on);
  const [code, setCode] = React.useState(start.code);
  const set = (change: Partial<ScheduleForm>) => setForm((current) => ({ ...current, ...change }));
  const written = writeSchedule(form);
  const wrong = "wrong" in written ? written.wrong : null;
  const context = parseObject(code);
  const changed = JSON.stringify(form) !== JSON.stringify(start.form) || notes !== start.notes || on !== start.on || code !== start.code;
  const { busy, problem, save } = useSaving(changed);
  const savedZone = start.form.zone;
  const zoneName = words.zone;
  const zones = React.useMemo(() => zoneChoices(timeZone, savedZone).map((zone) => <option key={zone} value={zone}>{zoneName(zone)}</option>), [timeZone, savedZone, zoneName]);

  const submit = () =>
    save(async () => {
      if (!("schedule" in written) || !context) throw new Error(t("saveFailed"));
      const ui = createUiClient();
      if (item) {
        await ui.updateResource({ resource: "workflow_schedule_triggers", id: item.id, patch: { schedule: written.schedule, context_patch: context, enabled: on, notes: notes.trim() || null } });
        return item.id;
      }
      const created = text((await ui.createWorkflowScheduleTrigger({ workflowTemplateId: templateId, schedule: written.schedule, contextPatch: context, enabled: on, notes: notes.trim() || null }))?.workflow_schedule_trigger_id);
      if (!created) throw new Error(t("saveFailed"));
      return created;
    }, onSaved);

  return (
    <EditorFrame title={t(item ? "editSchedule" : "addSchedule")} testId={`${testId}-modal`} submitTestId={`${testId}-submit`} busy={busy} problem={problem} ready={!wrong && Boolean(context) && (changed || !item)} onClose={onClose} onSave={() => void submit()}>
      {guide ? <Notice tone="neutral" icon="truck" data-testid={`${PREFIX}-schedules-shipment-guide`}>{t(guide.kind === "shipment_create_reserved" ? "guideReserved" : "guide")}</Notice> : null}
      <Field label={t("repeats")} htmlFor={`${id}-kind`}>
        <select className={fieldClasses} value={form.kind} disabled={busy} onChange={(event) => set({ kind: event.target.value as ScheduleForm["kind"] })} data-testid={`${testId}-type`}>
          {(["daily", "weekly", "interval"] as const).map((kind) => <option key={kind} value={kind}>{t(`kinds.${kind}`)}</option>)}
        </select>
      </Field>
      {form.kind === "interval" ? (
        <div className="grid grid-cols-2 items-start gap-2">
          <Field label={t("everyLabel")} htmlFor={`${id}-every`} error={wrong === "every" ? t("everyWrong") : undefined}>
            <input className={fieldClasses} inputMode="numeric" value={form.every} disabled={busy} onChange={(event) => set({ every: event.target.value })} data-testid={`${testId}-interval-value`} />
          </Field>
          <Field label={t("unit")} htmlFor={`${id}-unit`}>
            <select className={fieldClasses} value={form.unit} disabled={busy} onChange={(event) => set({ unit: event.target.value as ScheduleForm["unit"] })} data-testid={`${testId}-interval-unit`}>
              {(["minutes", "hours", "days", ...(form.unit === "seconds" ? (["seconds"] as const) : [])] as const).map((unit) => <option key={unit} value={unit}>{t(`units.${unit}`)}</option>)}
            </select>
          </Field>
        </div>
      ) : null}
      {form.kind === "weekly" ? (
        <fieldset>
          <legend className="mb-1.5 font-medium">{t("days")}</legend>
          <div className="flex flex-wrap gap-1.5">
            {WEEK.map((day) => (
              <label key={day} className="inline-flex min-h-[44px] cursor-pointer items-center rounded-full border border-ui-border-strong px-3 text-[13px] has-[:checked]:border-ui-accent has-[:checked]:bg-ui-accent-soft has-[:checked]:text-ui-accent-soft-ink has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ui-accent md:min-h-[32px]">
                <input type="checkbox" className="sr-only" disabled={busy} checked={form.days.includes(day)} onChange={(event) => set({ days: event.target.checked ? [...form.days, day] : form.days.filter((entry) => entry !== day) })} data-testid={`${testId}-weekday-${day}`} />
                {words.day(day)}
              </label>
            ))}
          </div>
          {wrong === "days" ? <p role="alert" className="mt-1.5 text-[13px] text-ui-danger">{t("daysWrong")}</p> : null}
        </fieldset>
      ) : null}
      {form.kind === "interval" ? null : (
        <Field label={t("at")} htmlFor={`${id}-at`} error={wrong === "at" ? t("atWrong") : undefined}>
          <input type="time" className={fieldClasses} value={form.at} disabled={busy} onChange={(event) => set({ at: event.target.value })} data-testid={`${testId}-time`} />
        </Field>
      )}
      <Field label={t("zone")} htmlFor={`${id}-zone`}>
        <select className={fieldClasses} value={form.zone} disabled={busy} onChange={(event) => set({ zone: event.target.value })} data-testid={`${testId}-timezone`}>
          {zones}
        </select>
      </Field>
      {"schedule" in written ? <p className="rounded-xl bg-ui-highlight/60 px-3 py-2" aria-live="polite">{words.schedule(written.schedule)}</p> : null}
      <RunDetails id={id} code={code} onChange={setCode} disabled={busy} testId={`${testId}-context-patch`} />
      <NotesAndSwitch id={id} notes={notes} on={on} disabled={busy} onNotes={setNotes} onSwitch={setOn} testId={testId} />
    </EditorFrame>
  );
}

/** The ways a run can end. Some have two stored spellings, which people should not have to know. */
const ENDINGS = ["completed", "succeeded", "failed", "error", "timed_out", "timeout", "cancelled", "canceled", "stopped"];

function LinkEditor({ templateId, kind, item, onClose, onSaved }: { templateId: string; kind: "after" | "then"; item: Item | null; onClose: () => void; onSaved: (id: string) => Promise<void> }) {
  const t = useTranslations("portal.templates.starts");
  const names = useWorkflowNames();
  const words = useTemplateWords();
  const workflows = useWorkflows();
  const { can } = usePortal();
  const id = React.useId();
  const testId = `${PREFIX}-workflow-runs-editor`;
  const own = kind === "after" ? "source_workflow_template_id" : "target_workflow_template_id";
  const [start] = React.useState(() => ({
    other: text(item?.row[own]),
    statuses: item && statusesOf(item.row).length ? statusesOf(item.row) : ["completed"],
    notes: text(item?.row.notes),
    on: item ? isOn(item.row) : true,
    code: asCode(item?.row.context_patch),
  }));
  const [other, setOther] = React.useState(start.other);
  const [statuses, setStatuses] = React.useState(start.statuses);
  const [notes, setNotes] = React.useState(start.notes);
  const [on, setOn] = React.useState(start.on);
  const [code, setCode] = React.useState(start.code);
  const known = useQuery({
    queryKey: ["portal-run-statuses"],
    enabled: can("lookups.read"),
    staleTime: 10 * 60_000,
    queryFn: async () => ((await createUiClient().listLookupValues("workflow_run_status")) as Rec[]).map((row) => text(row.value) || text(row.key)).filter(Boolean),
  });
  const stored = known.data?.length ? known.data.filter((status) => ENDINGS.includes(status)) : ["completed", "failed", "cancelled"];
  const endings = new Map<string, string[]>();
  for (const status of new Set([...stored, ...start.statuses])) {
    const label = names.run(status).label;
    endings.set(label, [...(endings.get(label) ?? []), status]);
  }
  const context = parseObject(code);
  const changed = JSON.stringify({ other, statuses, notes, on, code }) !== JSON.stringify(start);
  const { busy, problem, save } = useSaving(changed);
  const choices = (workflows.data ?? [])
    .filter((row) => row.id !== templateId)
    // Two workflows can share a name: one from MasarX and the organization's own copy.
    .map((row) => ({ id: text(row.id), name: [names.workflow(row.name), words.owner(row.scope_type), row.status === "active" ? "" : words.status(row.status).label].filter(Boolean).join(" · ") }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const submit = () =>
    save(async () => {
      const ui = createUiClient();
      const sourceWorkflowTemplateId = kind === "after" ? other : templateId;
      const targetWorkflowTemplateId = kind === "after" ? templateId : other;
      const shared = { sourceWorkflowTemplateId, targetWorkflowTemplateId, sourceStatuses: statuses, contextPatch: context, enabled: on };
      if (item) {
        if ((await ui.updateWorkflowRunTrigger({ ...shared, workflowRunTriggerId: item.id, notes: notes.trim() }))?.workflow_run_trigger_id !== item.id) throw new Error(t("saveFailed"));
        return item.id;
      }
      const created = text((await ui.createWorkflowRunTrigger({ ...shared, notes: notes.trim() || null }))?.workflow_run_trigger_id);
      if (!created) throw new Error(t("saveFailed"));
      return created;
    }, onSaved);

  return (
    <EditorFrame title={t(item ? "editLink" : kind === "after" ? "addAfter" : "addThen")} testId={testId} submitTestId={`${testId}-save`} busy={busy} problem={problem} ready={Boolean(other && statuses.length && context) && (changed || !item)} onClose={onClose} onSave={() => void submit()}>
      <Field label={t(kind === "after" ? "afterWhich" : "thenWhich")} htmlFor={`${id}-other`} error={workflows.error ? t("workflowsFailed") : undefined}>
        <select className={fieldClasses} value={other} disabled={busy || workflows.isPending} onChange={(event) => setOther(event.target.value)} data-testid={`${testId}-${kind === "after" ? "source" : "target"}-template`}>
          <option value="">{workflows.isPending ? t("loading") : t("choose")}</option>
          {choices.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
      </Field>
      <fieldset data-testid={`${testId}-statuses`}>
        <legend className="mb-1 font-medium">{t(kind === "after" ? "afterHow" : "thenHow")}</legend>
        <div className="grid grid-cols-2 gap-x-3">
          {[...endings].map(([label, group]) => (
            <label key={label} className="flex min-h-[44px] items-center gap-2 md:min-h-[32px]">
              <input type="checkbox" disabled={busy} checked={group.some((status) => statuses.includes(status))} onChange={(event) => setStatuses(event.target.checked ? [...statuses, ...group] : statuses.filter((status) => !group.includes(status)))} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" />
              {label}
            </label>
          ))}
        </div>
        {statuses.length ? null : <p role="alert" className="text-[13px] text-ui-danger">{t("statusWrong")}</p>}
      </fieldset>
      <RunDetails id={id} code={code} onChange={setCode} disabled={busy} testId={`${testId}-context-patch`} />
      <NotesAndSwitch id={id} notes={notes} on={on} disabled={busy} onNotes={setNotes} onSwitch={setOn} testId={testId} />
    </EditorFrame>
  );
}

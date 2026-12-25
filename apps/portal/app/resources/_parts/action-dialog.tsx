"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, type UiCommandDefinition } from "@masarx/api";
import { cn, formatUiError, Modal, ModalContent, ModalTitle, reportUiEvent, useToast } from "@masarx/ui/client";
import { ActionButton, Chip, Choice, Field, fieldClasses, Notice, type Tone } from "../../_kit";
import { usePortal, type Row } from "../../_kit/client";
import { outcomeOf, runEach, runFields, runPayload, type Outcome, type RunField } from "./run-action";

const TONES: Record<Outcome, Tone> = { done: "success", waiting: "info", blocked: "danger", notScanned: "warning", taken: "warning", failed: "danger" };
type Answer = { outcome: Outcome; error?: string };

/** Runs one action for each record and says what happened, in the person's words. */
export function useRunAction(resourceKey: string, idKey: string, onDone: () => Promise<void>) {
  const t = useTranslations("portal.operations");
  const { toast } = useToast();
  return React.useCallback(
    async (command: UiCommandDefinition, rows: Row[], values: Record<string, string>, onProgress: (done: number) => void) => {
      const ui = createUiClient();
      const answers = await runEach(
        rows,
        async (row): Promise<Answer> => {
          try {
            return { outcome: outcomeOf(await ui.rpc(command.execution!.rpc!, runPayload(command, resourceKey, String(row[idKey] ?? ""), values))) };
          } catch (error) {
            return { outcome: "failed", error: formatUiError(error, t("run.failed")) };
          }
        },
        onProgress
      );
      const count = (outcome: Outcome) => answers.filter((answer) => answer.outcome === outcome).length;
      const waiting = count("waiting");
      const done = count("done");
      if (done || waiting) {
        const said = t.has(`commands.${command.key}.done`) ? t(`commands.${command.key}.done`, { count: done }) : t("run.done", { count: done });
        toast({ tone: "success", title: [done ? said : "", waiting ? t("run.waiting", { count: waiting }) : ""].filter(Boolean).join(" ") });
      }
      void onDone();
      return answers;
    },
    [idKey, onDone, resourceKey, t, toast]
  );
}

export function ActionDialog({ command, resourceKey, idKey, rows, nameOf, testId, onClose, onDone }: {
  command: UiCommandDefinition;
  resourceKey: string;
  idKey: string;
  rows: Row[];
  nameOf: (row: Row) => string;
  testId: string;
  /** `ran` is true when the action was carried out for at least some of the records. */
  onClose: (ran: boolean) => void;
  onDone: () => Promise<void>;
}) {
  const t = useTranslations("portal.operations");
  const run = useRunAction(resourceKey, idKey, onDone);
  const fields = React.useMemo(() => runFields(command), [command]);
  const counting = command.key === "warehouse_transfers.reconcile_destination";
  const loading = command.key === "routes.scan_load";
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [checked, setChecked] = React.useState(false);
  const [progress, setProgress] = React.useState<number | null>(null);
  const [answers, setAnswers] = React.useState<Answer[] | null>(null);
  const [scanned, setScanned] = React.useState<string[]>([]);
  const form = React.useRef<HTMLFormElement>(null);
  const busy = progress !== null;
  const single = rows.length === 1;

  // Everyone starts from the number of shipments on the transfer and changes it only when something is off.
  const listed = useQuery({
    queryKey: ["portal-count", "transfer-items", rows[0]?.[idKey]],
    enabled: counting,
    queryFn: async () => (await createUiClient().listResource("warehouse_transfer_items", { transfer_id: String(rows[0]?.[idKey]) }, 1, 0, null)).total ?? null,
  });
  const whole = (value: string) => (/^\d+$/.test(value.trim()) ? Number(value) : null);
  const expected = listed.data ?? null;
  const filled: Record<string, string> = { ...values };
  if (counting && expected !== null) {
    filled.received_shipment_count = values.received_shipment_count ?? String(expected);
    const got = whole(filled.received_shipment_count);
    if (got !== null) filled.missing_shipment_count = values.missing_shipment_count ?? String(Math.max(0, expected - got));
  }
  const problem = (field: RunField) => {
    const value = (filled[field.key] ?? "").trim();
    if (!value) return field.required ? t(field.kind === "scan" ? "run.scanNeeded" : field.kind === "choice" ? "run.chooseNeeded" : "run.needed") : undefined;
    return field.kind === "number" && whole(value) === null ? t("run.numberNeeded") : undefined;
  };

  const report = (event: string) =>
    reportUiEvent({ type: `ui.bulk_action.${event}`, timestamp: new Date().toISOString(), context: resourceKey, name: command.key, message: command.label });
  const opened = React.useRef(false);
  React.useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    report("confirm.open");
  });
  const close = () => {
    if (busy) return;
    if (!answers) report("confirm.cancel");
    onClose(scanned.length > 0);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setChecked(true);
    if (fields.some(problem)) {
      window.setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"], fieldset[data-invalid] input')?.focus(), 0);
      return;
    }
    setProgress(0);
    setAnswers(null);
    report("execute");
    const results = await run(command, rows, filled, setProgress);
    setProgress(null);
    if (results.some((answer) => answer.outcome !== "done" && answer.outcome !== "waiting")) return setAnswers(results);
    if (!loading) return onClose(true);
    // A driver's van is loaded box after box, so the dialog waits for the next scan.
    setScanned((current) => [filled.barcode!.trim(), ...current]);
    setValues({});
    setChecked(false);
    window.setTimeout(() => form.current?.querySelector<HTMLElement>("input")?.focus(), 0);
  };

  const reason = (answer: Answer) => answer.error ?? t(`run.${answer.outcome}`, { count: 1 });
  const finished = answers !== null && !single;
  return (
    <Modal open onOpenChange={(open: boolean) => (open ? undefined : finished ? onClose(true) : close())}>
      <ModalContent aria-describedby={undefined} className="max-h-[calc(100dvh-2rem)] overflow-y-auto text-sm text-ui-ink" data-testid={`${testId}-confirm-dialog`}>
        <ModalTitle>
          {t.has(`commands.${command.key}.titleMany`) && !single
            ? t(`commands.${command.key}.titleMany`, { count: rows.length })
            : single ? command.execution?.confirm?.title ?? command.label : `${command.label} (${rows.length})`}
        </ModalTitle>
        {command.execution?.confirm?.description && !finished ? <p className="mt-1.5 text-ui-muted">{command.execution.confirm.description}</p> : null}
        {finished ? (
          <Results rows={rows} answers={answers} nameOf={nameOf} reason={reason} onClose={() => onClose(true)} />
        ) : (
          <form ref={form} className="mt-4 flex flex-col gap-4" onSubmit={submit} noValidate>
            {fields.length ? (
              <div className="grid gap-4 sm:grid-cols-2">
                {fields.map((field) => (
                  <RunInput
                    key={field.key}
                    id={`${testId}-confirm-field-${field.key}`}
                    field={field}
                    value={filled[field.key] ?? ""}
                    disabled={busy}
                    error={checked ? problem(field) : undefined}
                    hint={field.key === "received_shipment_count" && expected !== null ? t("run.listed", { count: expected }) : undefined}
                    onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
                  />
                ))}
              </div>
            ) : null}
            <div aria-live="polite" className="empty:hidden">
              {scanned.length ? (
                <Notice tone="success" icon="check">
                  {t("run.scanned", { count: scanned.length })} <bdi className="font-mono text-[13px]">{scanned[0]}</bdi>
                </Notice>
              ) : null}
            </div>
            {answers ? <Notice tone="danger" role="alert" data-testid={`${testId}-feedback`}>{reason(answers[0]!)}</Notice> : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {busy && !single ? <span role="status" className="me-auto tabular-nums text-ui-subtle">{t("run.progress", { done: progress, total: rows.length })}</span> : null}
              <ActionButton onClick={close} disabled={busy} data-testid={`${testId}-confirm-cancel`}>{t(scanned.length ? "close" : "cancel")}</ActionButton>
              <ActionButton type="submit" kind={command.key === "user_devices.revoke" || command.key.endsWith(".refuse_assignment") ? "danger" : "main"} busy={busy} data-testid={`${testId}-confirm-submit`}>
                {command.label}
              </ActionButton>
            </div>
          </form>
        )}
      </ModalContent>
    </Modal>
  );
}

function Results({ rows, answers, nameOf, reason, onClose }: { rows: Row[]; answers: Answer[]; nameOf: (row: Row) => string; reason: (answer: Answer) => string; onClose: () => void }) {
  const t = useTranslations("portal.operations");
  const wrong = answers.flatMap((answer, index) => (answer.outcome === "done" || answer.outcome === "waiting" ? [] : [{ answer, row: rows[index]!, index }]));
  return (
    <div className="mt-4 flex flex-col gap-4">
      <Notice tone="warning" role="alert">{t("run.partly", { count: wrong.length, total: rows.length })}</Notice>
      <ul className="max-h-72 divide-y divide-ui-border/60 overflow-y-auto" tabIndex={0} aria-label={t("run.notDone")}>
        {wrong.map(({ answer, row, index }) => (
          <li key={index} className="py-2">
            <div className="flex items-center gap-2">
              <b className="min-w-0 flex-1 break-words font-medium"><bdi>{nameOf(row)}</bdi></b>
              <Chip tone={TONES[answer.outcome]}>{t("run.notDone")}</Chip>
            </div>
            <p className="mt-0.5 text-[13px] text-ui-muted">{reason(answer)}</p>
          </li>
        ))}
      </ul>
      <div className="flex justify-end"><ActionButton autoFocus onClick={onClose}>{t("close")}</ActionButton></div>
    </div>
  );
}

function RunInput({ id, field, value, error, hint, disabled, onChange }: { id: string; field: RunField; value: string; error?: string; hint?: string; disabled: boolean; onChange: (value: string) => void }) {
  const t = useTranslations("portal.operations");
  const { can } = usePortal();
  const choices = useQuery({
    queryKey: ["portal-run-choices", field.kind, field.category],
    enabled: field.kind === "choice" || (field.kind === "zone" && can("zones.read")),
    queryFn: async (): Promise<{ value: string; label: string }[]> => {
      const ui = createUiClient();
      if (field.kind === "choice") return ((await ui.listLookupValues(field.category!)) ?? []).map((row) => ({ value: row.value, label: row.label }));
      const zones = await ui.listResource("zones", {}, 200, 0, { key: "name", direction: "asc" });
      return zones.items.map((zone) => ({ value: String(zone.id), label: String(zone.name ?? zone.code ?? "") }));
    },
  });
  const label = t.has(`inputs.${field.key}`) ? t(`inputs.${field.key}`) : field.key.replace(/_/g, " ");
  const word = (choice: { value: string; label: string }) => (t.has(`words.${choice.value}`) ? t(`words.${choice.value}`) : choice.label);
  if (field.kind === "zone" && !can("zones.read")) return null;
  if (field.kind === "choice") {
    return (
      <fieldset className="min-w-0 sm:col-span-2" disabled={disabled} data-invalid={error ? "" : undefined} aria-describedby={error ? `${id}-note` : undefined} data-testid={id}>
        <legend className="mb-1.5 font-medium">{label}</legend>
        {choices.isPending ? <p role="status" className="text-ui-subtle">{t("run.loading")}</p> : null}
        {choices.isError ? (
          <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void choices.refetch()}>{t("tryAgain")}</ActionButton>}>{t("run.choicesFailed")}</Notice>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-2">
          {choices.data?.map((choice, index) => (
            <Choice autoFocus={!index} key={choice.value} name={id} value={choice.value} label={word(choice)} checked={choice.value === value} onChange={() => onChange(choice.value)} />
          ))}
        </div>
        {error ? <p id={`${id}-note`} role="alert" className="mt-1.5 text-[13px] text-ui-danger">{error}</p> : null}
      </fieldset>
    );
  }
  const shared = {
    value, disabled, "data-testid": id,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(field.kind === "number" ? event.target.value.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660)) : event.target.value),
  };
  return (
    <Field htmlFor={id} label={label} optional={field.required ? undefined : t("run.optional")} error={error} hint={hint} className={field.kind === "number" ? undefined : "sm:col-span-2"}>
      {field.kind === "zone" ? (
        <select {...shared} className={fieldClasses}>
          <option value="">{t("placeholders.requested_zone_id")}</option>
          {choices.data?.map((zone) => <option key={zone.value} value={zone.value}>{zone.label}</option>)}
        </select>
      ) : field.kind === "long" ? (
        <textarea {...shared} rows={2} className={cn(fieldClasses, "py-2")} />
      ) : (
        <input
          {...shared}
          autoFocus={field.kind === "scan"}
          autoComplete="off"
          dir={field.kind === "text" || field.kind === "scan" ? "ltr" : undefined}
          inputMode={field.kind === "number" ? "numeric" : undefined}
          placeholder={field.kind === "scan" ? t("placeholders.barcode") : undefined}
          className={cn(fieldClasses, field.kind === "number" && "tabular-nums", field.kind === "scan" && "font-mono")}
        />
      )}
    </Field>
  );
}

"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses, Notice } from "../../../_kit";
import { usePortal, type Row } from "../../../_kit/client";
import { text } from "../../../resources/_parts/resource-spec";
import { fromZonedInput, toZonedInput } from "../../../resources/_parts/zoned";
import { TypedTimeNote } from "../../../_kit/typed-time-note";

/** What the ticked pickups already say about the run: their branch, the day of the earliest one, and the hours that cover that day. */
export function suggestRun(rows: Row[], timeZone: string, now = new Date()) {
  const branches = new Set(rows.map((row) => text(row.branch_id)));
  const today = toZonedInput(now.toISOString(), timeZone).slice(0, 10);
  const first = rows.map((row) => text(row.requested_window_start_at)).filter(Boolean).sort()[0];
  const day = first ? toZonedInput(first, timeZone).slice(0, 10) : today;
  const past = day < today;
  const local = (key: string) =>
    past || !first ? [] : rows.map((row) => toZonedInput(text(row[key]), timeZone)).filter((value) => value.startsWith(day)).map((value) => value.slice(11, 16)).sort();
  return {
    branch: branches.size === 1 ? [...branches][0]! : "",
    date: past ? today : day,
    start: local("requested_window_start_at")[0] ?? "",
    end: local("requested_window_end_at").at(-1) ?? "",
  };
}

export function NewRun({ rows, onClose, onDone, wavesHref }: { rows: Row[]; onClose: () => void; onDone: () => Promise<void>; wavesHref: string }) {
  const t = useTranslations("portal.pickups.runForm");
  const { timeZone } = usePortal();
  const router = useRouter();
  const { toast } = useToast();
  const [form, setForm] = React.useState(() => suggestRun(rows, timeZone));
  const [key, setKey] = React.useState(() => crypto.randomUUID());
  const [checked, setChecked] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const organizationId = text(rows[0]?.organization_id);
  const mixed = rows.some((row) => text(row.organization_id) !== organizationId);
  const options = useQuery({
    queryKey: ["portal-assign-options", organizationId],
    queryFn: () => createUiClient().rpc<{ branches: { value: string; label: string }[] }>("pickup_assignment_options_v1", { p_organization_id: organizationId, p_limit: 250 }),
  });
  const set = (patch: Partial<typeof form>) => {
    setForm((current) => ({ ...current, ...patch }));
    setKey(crypto.randomUUID());
  };
  const backwards = Boolean(form.start && form.end && form.end <= form.start);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!form.date || backwards || mixed) return;
    setSaving(true);
    setError(null);
    try {
      const result = await createUiClient().rpc<{ route_run_id?: string } | null>("create_pickup_wave_v1", {
        p_input: {
          organization_id: organizationId,
          branch_id: form.branch || null,
          planned_date: form.date,
          planned_start_at: form.start ? fromZonedInput(`${form.date}T${form.start}`, timeZone) : null,
          planned_end_at: form.end ? fromZonedInput(`${form.date}T${form.end}`, timeZone) : null,
          idempotency_key: key,
          shipment_ids: rows.map((row) => row.shipment_id),
          metadata: { source: "portal.operations.pickups.waves.create" },
        },
      });
      toast({ tone: "success", title: t("done") });
      await onDone();
      router.push(result?.route_run_id ? `${wavesHref}?open=${encodeURIComponent(result.route_run_id)}` : wavesHref);
      onClose();
    } catch (cause) {
      setError(formatUiError(cause, t("failed")));
      setSaving(false);
    }
  };

  return (
    <Modal open onOpenChange={(open: boolean) => (open || saving ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink" data-testid="portal-pickup-waves-create-form">
        <ModalTitle>{t("title", { count: rows.length })}</ModalTitle>
        <form className="mt-4 flex flex-col gap-4" onSubmit={submit} noValidate>
          {mixed ? <Notice tone="danger" role="alert">{t("mixed")}</Notice> : null}
          {options.error ? (
            <Notice tone="warning" role="alert" data-testid="portal-pickup-waves-lookup-error" actions={<ActionButton size="sm" onClick={() => void options.refetch()}>{t("retry")}</ActionButton>}>
              {formatUiError(options.error, t("branchesFailed"))}
            </Notice>
          ) : null}
          <Field htmlFor="run-branch" label={t("branch")} optional={t("optional")}>
            <select className={fieldClasses} value={form.branch} onChange={(event) => set({ branch: event.target.value })}>
              <option value="">{t("noBranch")}</option>
              {(options.data?.branches ?? []).map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
            </select>
          </Field>
          <Field htmlFor="run-date" label={t("date")} error={checked && !form.date ? t("chooseDate") : undefined}>
            <input type="date" className={fieldClasses} value={form.date} onChange={(event) => set({ date: event.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field htmlFor="run-start" label={t("start")} optional={t("optional")}>
              <input type="time" className={fieldClasses} value={form.start} onChange={(event) => set({ start: event.target.value })} />
            </Field>
            <Field htmlFor="run-end" label={t("end")} optional={t("optional")} error={checked && backwards ? t("backwards") : undefined}>
              <input type="time" className={fieldClasses} value={form.end} onChange={(event) => set({ end: event.target.value })} />
            </Field>
          </div>
          <TypedTimeNote />
          {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton onClick={onClose} disabled={saving}>{t("cancel")}</ActionButton>
            <ActionButton type="submit" kind="main" busy={saving} disabled={mixed} data-testid="portal-pickup-waves-create-submit">{t("save")}</ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}

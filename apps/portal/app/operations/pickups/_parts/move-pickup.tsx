"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import {
  cn,
  formatUiError,
  Modal,
  ModalContent,
  ModalTitle,
  useToast,
} from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses, Notice } from "../../../_kit";
import { usePortal, type Row } from "../../../_kit/client";
import { record, text } from "../../../resources/_parts/resource-spec";
import { fromZonedInput, toZonedInput } from "../../../resources/_parts/zoned";
import { TypedTimeNote } from "../../../_kit/typed-time-note";

type Result = { ok?: boolean; error?: { code?: string } } | null;

/** A new time to collect. A failed pickup opens again, and one on a run stays on it when the time fits. */
export function MovePickup({
  row,
  title,
  onClose,
  onDone,
}: {
  row: Row;
  title: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const t = useTranslations("portal.pickups.move");
  const { scopeType, timeZone } = usePortal();
  const { toast } = useToast();
  const asked = record(row.pickup_request);
  const [start, setStart] = React.useState(() =>
    toZonedInput(
      row.requested_window_start_at ?? asked.requested_window_start_at,
      timeZone,
    ),
  );
  const [end, setEnd] = React.useState(() =>
    toZonedInput(
      row.requested_window_end_at ?? asked.requested_window_end_at,
      timeZone,
    ),
  );
  const [reason, setReason] = React.useState("");
  // The same input keeps its key, so a retry after a lost reply cannot apply twice.
  const [key, setKey] = React.useState(() => crypto.randomUUID());
  const [checked, setChecked] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const change =
    (set: (value: string) => void) =>
    (event: { target: { value: string } }) => {
      set(event.target.value);
      setKey(crypto.randomUUID());
      setError(null);
    };
  const backwards = !end || end <= start;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!start || backwards || !reason.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await createUiClient().rpc<Result>(
        scopeType === "client" || scopeType === "sender"
          ? "portal_pickup_reschedule_v1"
          : "pickup_request_reschedule_v1",
        {
          p_input: {
            pickup_request_id: text(row.shipment_id),
            window_start_at: fromZonedInput(start, timeZone),
            window_end_at: fromZonedInput(end, timeZone),
            reason: reason.trim(),
            idempotency_key: key,
          },
        },
      );
      if (result?.ok !== true) {
        const code = text(result?.error?.code);
        setError(t(t.has(`errors.${code}`) ? `errors.${code}` : "failed"));
        setSaving(false);
        return;
      }
      toast({ tone: "success", title: t("done") });
      onClose();
      await onDone();
    } catch (cause) {
      setError(formatUiError(cause, t("failed")));
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open: boolean) => (open || saving ? undefined : onClose())}
    >
      <ModalContent
        aria-describedby={undefined}
        className="text-sm text-ui-ink"
        data-testid="portal-pickup-move-form"
      >
        <ModalTitle>
          {t("title")} <bdi>{title}</bdi>
        </ModalTitle>
        <form className="mt-4 flex flex-col gap-4" onSubmit={submit} noValidate>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              htmlFor="move-start"
              label={t("start")}
              error={checked && !start ? t("chooseStart") : undefined}
            >
              <input
                type="datetime-local"
                className={fieldClasses}
                value={start}
                onChange={change(setStart)}
              />
            </Field>
            <Field
              htmlFor="move-end"
              label={t("end")}
              error={checked && backwards ? t("chooseEnd") : undefined}
            >
              <input
                type="datetime-local"
                className={fieldClasses}
                min={start || undefined}
                value={end}
                onChange={change(setEnd)}
              />
            </Field>
          </div>
          <TypedTimeNote />
          <Field
            htmlFor="move-reason"
            label={t("reason")}
            error={checked && !reason.trim() ? t("enterReason") : undefined}
          >
            <textarea
              rows={2}
              dir="auto"
              className={cn(fieldClasses, "py-2")}
              value={reason}
              onChange={change(setReason)}
            />
          </Field>
          {error ? (
            <Notice tone="danger" role="alert">
              {error}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton onClick={onClose} disabled={saving}>
              {t("cancel")}
            </ActionButton>
            <ActionButton
              type="submit"
              kind="main"
              busy={saving}
              data-testid="portal-pickup-move-submit"
            >
              {t("save")}
            </ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}

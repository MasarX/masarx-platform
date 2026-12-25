"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses } from "../../_kit";
import { ActionError, Dialog } from "./bits";

export const STATUSES = ["draft", "active", "archived"] as const;
export type TemplateStatus = (typeof STATUSES)[number];

/** Turns a workflow on or off. The reason is required because it goes into the record of changes. */
export function StatusDialog({ open, onClose, templateId, current, target, allowActive, testIdPrefix }: {
  open: boolean;
  onClose: () => void;
  templateId: string;
  current: TemplateStatus;
  target: TemplateStatus;
  allowActive: boolean;
  testIdPrefix: string;
}) {
  const t = useTranslations("portal.templates.change");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [next, setNext] = React.useState<TemplateStatus>(target);
  const [reason, setReason] = React.useState("");
  const [missing, setMissing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  const save = async () => {
    if (!reason.trim()) {
      setMissing(true);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await createUiClient().setWorkflowTemplateStatus({ workflowTemplateId: templateId, status: next, reason: reason.trim() });
      await queryClient.invalidateQueries({ queryKey: ["resource"] });
      toast({ tone: "success", title: t(`done.${next}`) });
      setReason("");
      onClose();
    } catch (error) {
      setProblem(formatUiError(error, t("failed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      busy={busy}
      title={t("title")}
      testId={`${testIdPrefix}-status-modal`}
      actions={
        <ActionButton kind={next === "active" ? "main" : "danger"} busy={busy} disabled={next === current} onClick={() => void save()} data-testid={`${testIdPrefix}-status-submit`}>
          {t(`confirm.${next}`)}
        </ActionButton>
      }
    >
      <Field label={t("status")} htmlFor={`${testIdPrefix}-status-field`} hint={t(`body.${next}`)}>
        <select className={fieldClasses} value={next} disabled={busy} onChange={(event) => setNext(event.target.value as TemplateStatus)} data-testid={`${testIdPrefix}-status-select`}>
          {STATUSES.filter((value) => allowActive || value !== "active").map((value) => <option key={value} value={value}>{t(`options.${value}`)}</option>)}
        </select>
      </Field>
      <Field label={t("reason")} htmlFor={`${testIdPrefix}-status-why`} error={missing ? t("reasonMissing") : undefined}>
        <textarea
          rows={3}
          required
          value={reason}
          disabled={busy}
          onChange={(event) => {
            setReason(event.target.value);
            setMissing(false);
          }}
          data-testid={`${testIdPrefix}-status-reason`}
          className={`${fieldClasses} py-2`}
        />
      </Field>
      {problem ? <ActionError>{problem}</ActionError> : null}
    </Dialog>
  );
}

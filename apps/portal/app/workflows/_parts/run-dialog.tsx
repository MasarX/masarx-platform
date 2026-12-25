"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses, Notice } from "../../_kit";
import { usePortal } from "../../_kit/client";
import { ActionError, Dialog } from "./bits";

/** Null means the text is not a JSON object. */
export function parseInput(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Starts a real run of a workflow, new or in place of an earlier one, then opens it. */
export function RunDialog({ open, onClose, templateId, active, input, again, testIdPrefix }: {
  open: boolean;
  onClose: () => void;
  templateId: string;
  active: boolean;
  input?: unknown;
  again?: boolean;
  testIdPrefix: string;
}) {
  const t = useTranslations("portal.runs.start");
  const router = useRouter();
  const queryClient = useQueryClient();
  const { href } = usePortal();
  const { toast } = useToast();
  const initial = React.useMemo(() => JSON.stringify(input ?? {}, null, 2), [input]);
  const [edited, setRaw] = React.useState<string | null>(null);
  // The steps of an earlier run can still be loading, so the prepared input is used until someone changes it.
  const raw = edited ?? initial;
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  const start = async () => {
    const payload = parseInput(raw);
    if (!payload) {
      setProblem("input");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const result = await createUiClient().startWorkflowRun({ workflowTemplateId: templateId, payload, requireActive: active });
      const runId = result?.workflow_run_id?.trim();
      if (!runId) throw new Error(t("failed"));
      toast({ tone: "success", title: t("started") });
      void queryClient.invalidateQueries({ queryKey: ["resource"] });
      void queryClient.invalidateQueries({ queryKey: ["portal-list", "workflow_runs"] });
      onClose();
      router.push(href(`/workflows/runs/${encodeURIComponent(runId)}`));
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
      title={t(again ? "againTitle" : "testTitle")}
      testId={`${testIdPrefix}-test-run-modal`}
      actions={
        <ActionButton kind="main" busy={busy} onClick={() => void start()} data-testid={`${testIdPrefix}-test-run-submit`}>
          {t(again ? "again" : "test")}
        </ActionButton>
      }
    >
      <p>{t(again ? "againBody" : "testBody")}</p>
      {active ? null : <Notice tone="warning">{t("off")}</Notice>}
      <details open={problem === "input" || undefined} className="rounded-xl border border-ui-border">
        <summary className="flex min-h-[44px] cursor-pointer items-center px-3 text-ui-muted">{t("input")}</summary>
        <div className="p-3 pt-0">
          <Field label={t("inputLabel")} hint={t("inputHint")} htmlFor={`${testIdPrefix}-input`} error={problem === "input" ? t("inputInvalid") : undefined}>
            <textarea
              dir="ltr"
              rows={8}
              value={raw}
              disabled={busy}
              onChange={(event) => setRaw(event.target.value)}
              data-testid={`${testIdPrefix}-test-run-payload`}
              className={`${fieldClasses} py-2 font-mono`}
            />
          </Field>
        </div>
      </details>
      {problem && problem !== "input" ? <ActionError>{problem}</ActionError> : null}
    </Dialog>
  );
}

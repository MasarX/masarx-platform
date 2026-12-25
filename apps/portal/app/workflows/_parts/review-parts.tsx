"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, reportUiEvent, useToast } from "@masarx/ui/client";
import { ActionButton, Facts, Field, fieldClasses, Notice, type Tone } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { ActionError, Dialog, linkClasses } from "./bits";
import { text, useRelated, type Rec } from "./data";
import { readable } from "./names";

export const OPEN_REVIEWS = ["pending", "assigned", "escalated"];
export type Outcome = "approved" | "rejected";

export const isDecided = (task: Rec) => task.status === "resolved" || Boolean(task.resolution_outcome);

export function useReviewWords() {
  const t = useTranslations("portal.reviews");
  return React.useMemo(() => {
    const word = (group: string, value: unknown) => {
      const key = text(value);
      return key && t.has(`${group}.${key}`) ? t(`${group}.${key}`) : readable(key);
    };
    return {
      type: (value: unknown) => word("types", value),
      question: (value: unknown) => (text(value) && t.has(`questions.${text(value)}`) ? t(`questions.${text(value)}`) : t("questions.other")),
      /** Reasons are written by the system in English; the known ones are translated. */
      reason: (value: unknown) => {
        const key = text(value).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        return key && t.has(`reasons.${key}`) ? t(`reasons.${key}`) : readable(value);
      },
      state: (task: Rec): { label: string; tone: Tone } => {
        const key = isDecided(task) ? text(task.resolution_outcome) || "resolved" : text(task.status);
        const tone: Tone = key === "approved" ? "success" : key === "rejected" ? "danger" : isDecided(task) ? "neutral" : "warning";
        return { label: word("states", key), tone };
      },
    };
  }, [t]);
}

const isOwnRequest = (error: unknown) =>
  /cannot resolve your own request/i.test(text((error as { message?: unknown } | null)?.message));

/** What the reviewer needs to decide. */
export function ReviewFacts({ task, userId }: { task: Rec; userId: string | null }) {
  const t = useTranslations("portal.reviews");
  const words = useReviewWords();
  const format = useFormat();
  const { can, href } = usePortal();
  const shipmentId = text(task.shipment_id) || (task.resource_type === "shipment" ? text(task.resource_id) : "");
  const addressId = text(task.address_id) || (task.resource_type === "address" ? text(task.resource_id) : "");
  const shipment = useRelated("shipment_directory", can("shipments.read") ? shipmentId : null);
  const address = useRelated("addresses", addressId);
  const written = text(address?.raw_input);
  const suggested = [address?.normalized_line1, address?.normalized_line2, address?.district, address?.city, address?.postal_code]
    .map(text)
    .filter(Boolean)
    .join(t("comma"));
  const tracking = text(shipment?.tracking_number);

  return (
    <Facts
      items={[
        {
          label: t("fields.shipment"),
          value: tracking ? (
            <Link className={linkClasses} href={href(`/resources/shipments?id=${encodeURIComponent(shipmentId)}`)}>{tracking}</Link>
          ) : null,
        },
        { label: t("fields.recipient"), value: text(shipment?.recipient_label) },
        { label: t("fields.why"), value: words.reason(task.reason) },
        { label: t("fields.written"), value: written },
        { label: t("fields.suggested"), value: suggested && suggested !== written ? suggested : "" },
        { label: t("fields.team"), value: readable(task.queue_assignment) },
        { label: t("fields.owner"), value: <Person id={task.assigned_to} userId={userId} none={t("nobody")} /> },
        { label: t("fields.since"), value: format.dateTime(task.created_at) },
        { label: t("fields.due"), value: format.dateTime(task.sla_due_at) },
        ...(isDecided(task)
          ? [
              { label: t("fields.decidedBy"), value: <Person id={task.resolved_by} userId={userId} none={t("automatic")} /> },
              { label: t("fields.decidedAt"), value: format.dateTime(task.resolved_at) },
              { label: t("fields.note"), value: text(task.resolution_notes) },
            ]
          : []),
      ].filter((item) => item.value)}
    />
  );
}

export function Person({ id, userId, none }: { id: unknown; userId: string | null; none: string }) {
  const t = useTranslations("portal.reviews");
  const key = text(id);
  const person = useRelated("user_directory", key && key !== userId ? key : null);
  if (!key) return <>{none}</>;
  if (key === userId) return <>{t("you")}</>;
  return <>{text(person?.full_name) || text(person?.email) || t("someone")}</>;
}

/** A decision is final, so it is confirmed first, with room for the reason. Works for one review or many. */
export function DecisionDialog({ tasks, outcome, onClose, testIdPrefix }: {
  tasks: Rec[];
  outcome: Outcome | null;
  onClose: () => void;
  testIdPrefix: string;
}) {
  const t = useTranslations("portal.reviews.decide");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const open = outcome !== null && tasks.length > 0;

  const decide = async () => {
    if (!outcome) return;
    setBusy(true);
    setProblem(null);
    const errors: unknown[] = [];
    let overtaken = 0;
    for (const task of tasks) {
      try {
        // One at a time: each decision can resume a workflow, and a refusal must not stop the others.
        const saved = (await createUiClient().resolveManualReviewTask(String(task.id), outcome, reason.trim() || null)) as Rec | null;
        // The server keeps the first decision, so someone may have decided before this one arrived.
        if (saved?.resolution_outcome && saved.resolution_outcome !== outcome) overtaken += 1;
      } catch (error) {
        errors.push(error);
      }
    }
    const result = errors.length ? "error" : "success";
    reportUiEvent({ type: "ui.manual_review.resolve.result", timestamp: new Date().toISOString(), name: result });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["portal-list", "manual_review_tasks"] }),
      queryClient.invalidateQueries({ queryKey: ["portal-review"] }),
    ]);
    setBusy(false);
    if (errors.length) {
      // Trying again never helps with a request of your own, so say who can decide instead.
      const detail = isOwnRequest(errors[0]) ? t("own") : formatUiError(errors[0], t("failed"));
      setProblem(tasks.length > 1 ? t("someFailed", { failed: errors.length, total: tasks.length, detail }) : detail);
      return;
    }
    if (overtaken) toast({ tone: "warning", title: t("overtaken", { count: overtaken }) });
    else toast({ tone: "success", title: t(`done.${outcome}`, { count: tasks.length }) });
    setReason("");
    onClose();
  };

  if (!outcome) return null;
  return (
    <Dialog
      open={open}
      onClose={() => {
        setProblem(null);
        onClose();
      }}
      busy={busy}
      title={t(`title.${outcome}`, { count: tasks.length })}
      testId={`${testIdPrefix}-resolve-dialog`}
      actions={
        <ActionButton kind={outcome === "approved" ? "main" : "danger"} busy={busy} onClick={() => void decide()} data-testid={`${testIdPrefix}-resolve-submit`}>
          {t(outcome)}
        </ActionButton>
      }
    >
      <p>{t(`body.${outcome}`)}</p>
      <Field label={t("reason")} optional={t("optional")} htmlFor={`${testIdPrefix}-reason`}>
        <textarea
          rows={3}
          value={reason}
          disabled={busy}
          onChange={(event) => setReason(event.target.value)}
          data-testid={`${testIdPrefix}-resolve-notes`}
          className={`${fieldClasses} py-2`}
        />
      </Field>
      {problem ? <ActionError>{problem}</ActionError> : null}
    </Dialog>
  );
}

/** The question and its two answers, or why this person cannot answer. */
export function ReviewDecision({ task, onDecide, testIdPrefix }: { task: Rec; onDecide: (outcome: Outcome) => void; testIdPrefix: string }) {
  const t = useTranslations("portal.reviews");
  const words = useReviewWords();
  const { can } = usePortal();
  if (isDecided(task)) return null;
  return (
    <div className="flex flex-col gap-3">
      <p className="font-medium">{words.question(task.task_type)}</p>
      {can("manual_review.resolve") ? (
        <div className="flex flex-wrap gap-2">
          <ActionButton kind="main" icon="check" onClick={() => onDecide("approved")} data-testid={`${testIdPrefix}-resolve-approve`}>
            {t("decide.approved")}
          </ActionButton>
          <ActionButton onClick={() => onDecide("rejected")} data-testid={`${testIdPrefix}-resolve-reject`}>
            {t("decide.rejected")}
          </ActionButton>
        </div>
      ) : (
        <Notice tone="neutral" data-testid={`${testIdPrefix}-resolve-blocked`}>{t("cannotDecide")}</Notice>
      )}
    </div>
  );
}

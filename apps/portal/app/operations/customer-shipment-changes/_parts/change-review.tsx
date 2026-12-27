"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, ConfirmDialog, formatUiError, useToast } from "@masarx/ui/client";
import { ActionButton, ActionLink, Facts, Field, fieldClasses, Notice, Technical, type Tone } from "../../../_kit";
import { useFormat, usePortal, useShipmentStatus } from "../../../_kit/client";
import { applyProblem, reviewConfirmed, reviewError, STOPS, type Change, type ChangeOutcome, type ReviewAnswer } from "./change-request";

const TONES: Record<ChangeOutcome, Tone> = { pending_review: "warning", applied: "success", rejected: "neutral" };

export function useChangeWords() {
  const t = useTranslations("portal.changes");
  return React.useMemo(() => {
    const words = (group: string, key: string) =>
      key && t.has(`${group}.${key}`) ? t(`${group}.${key}`) : key.replace(/[._]/g, " ");
    return {
      type: (key: string) => words("types", key),
      channel: (key: string) => words("channels", key),
      field: (key: string) => words("fields", key.replace(/\./g, "_")),
      outcome: (key: ChangeOutcome) => ({ label: t(`outcomes.${key}`), tone: TONES[key] }),
    };
  }, [t]);
}

/** What the customer asked for next to what the shipment has now, and the decision. Give it the request id as `key`. */
/** `full` is the address of the request's own page, for the side panel. */
export function ChangeReview({ change, wide = false, full, testIdPrefix }: { change: Change; wide?: boolean; full?: string; testIdPrefix: string }) {
  const t = useTranslations("portal.changes.review");
  const kit = useTranslations("portal.kit.page");
  const words = useChangeWords();
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const { can, href } = usePortal();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [note, setNote] = React.useState("");
  const [asking, setAsking] = React.useState<"approved" | "rejected" | null>(null);
  const [busy, setBusy] = React.useState<"approved" | "rejected" | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<"approved" | "rejected" | null>(null);
  const canReview = can("manual_review.resolve");
  const resolved = change.resolved || Boolean(done);
  const own = `${testIdPrefix}-review`;

  const value = (field: string, raw: string) =>
    !raw ? <span className="text-ui-subtle">{kit("none")}</span> : field === "promised_delivery_date" ? format.date(raw) : raw;

  const decide = async (decision: "approved" | "rejected") => {
    if (busy) return;
    setBusy(decision);
    setError(null);
    try {
      const answer = await createUiClient().rpc<ReviewAnswer>("public_tracking_review_request_v1", {
        p_input: { support_case_id: change.id, decision, reason: note.trim() || null },
      });
      if (!reviewConfirmed(answer, change.id, decision)) {
        const problem = reviewError(answer);
        const code = applyProblem(problem?.code);
        setError(t.has(`errors.${code}`) ? t(`errors.${code}`) : problem ? formatUiError(problem, t("errors.failed")) : t("errors.unconfirmed"));
      } else {
        setDone(decision);
        toast({ tone: "success", title: t(decision === "approved" ? "applied" : "declined", { number: change.tracking }) });
      }
      await queryClient.invalidateQueries({ queryKey: ["portal-list"] });
      await queryClient.invalidateQueries({ queryKey: ["change-request", change.id] });
    } catch (failure) {
      setError(formatUiError(failure, t("errors.failed")));
    } finally {
      setBusy(null);
    }
  };

  const applyCode = applyProblem(change.applyError?.code);
  const stops = STOPS.includes(change.type);
  const columns = change.movedOn ? 3 : 2;
  // The distance says what two pins mean; the numbers themselves stay on the full page.
  const lines = wide || change.distance === null ? change.lines : change.lines.filter((line) => line.field !== "address.map_pin");

  return (
    <div className="flex flex-col gap-4">
      <p className="text-ui-muted">
        {[words.type(change.type), words.channel(change.channel), format.dateTime(change.createdAt)].filter(Boolean).join(" · ")}
      </p>

      <div className="divide-y divide-ui-border/60 border-y border-ui-border/60" data-testid={`${own}-lines`}>
        {stops ? (
          <div className="flex flex-col gap-2 py-2.5">
            <dl><Side label={t("why")} strong>{change.notes || t("noReason")}</Side></dl>
            {change.outcome === "pending_review" ? <p>{t(change.type === "cancel" ? "cancelEffect" : "returnEffect")}</p> : null}
          </div>
        ) : lines.length ? (
          lines.map((line) => (
            <div key={line.field} className="py-2.5">
              <h3 className="text-[13px] text-ui-subtle">{words.field(line.field)}</h3>
              <dl className={cn("mt-1 grid gap-3", wide && columns === 3 ? "sm:grid-cols-3" : "grid-cols-2")}>
                <Side label={t(change.outcome === "applied" ? "before" : "now")}>{value(line.field, line.before)}</Side>
                <Side label={t("asked")} strong>{value(line.field, line.asked)}</Side>
                {columns === 3 && line.current ? <Side label={t("today")}>{value(line.field, line.current)}</Side> : null}
              </dl>
            </div>
          ))
        ) : (
          <p className="py-2.5">{change.summary ? <bdi>{change.summary}</bdi> : t("noDetail")}</p>
        )}
      </div>

      {change.distance !== null ? <p className="text-ui-muted">{t("distance", { km: format.number(Math.round(change.distance * 10) / 10) })}</p> : null}

      <Facts
        items={[
          { label: t("customerNote"), value: stops ? "" : change.notes },
          { label: t("shipmentStatus"), value: change.shipmentStatus ? shipmentStatus(change.shipmentStatus).label : "" },
          { label: t("reference"), value: change.reference, mono: true },
          { label: t("due"), value: change.outcome === "pending_review" ? format.dateTime(change.dueAt) : "" },
          { label: t("reviewNote"), value: change.reviewReason },
        ].filter((item) => item.value)}
      />

      {change.applyError && change.outcome === "pending_review" ? (
        <Notice tone="warning">{t.has(`applyErrors.${applyCode}`) ? t(`applyErrors.${applyCode}`) : t("applyErrors.other")}</Notice>
      ) : null}

      {done ? (
        <Notice tone="success" icon="check" role="status" data-testid={`${own}-success`}>
          {t(done === "approved" ? "applied" : "declined", { number: change.tracking })}
        </Notice>
      ) : null}
      {resolved || !canReview ? (
        done ? null : (
          <p role="status" className="text-ui-muted" data-testid={`${own}-blocked`}>{t(resolved ? "resolved" : "notAllowed")}</p>
        )
      ) : (
        <form className="flex flex-col gap-3" onSubmit={(event) => event.preventDefault()} data-testid={`${own}-form`}>
          <Field htmlFor={`${own}-reason`} label={t("note")} optional={t("optional")} hint={change.channel === "portal_sender" || change.channel === "portal_client" ? t("noteHint") : undefined}>
            <textarea rows={2} dir="auto" value={note} disabled={Boolean(busy)} onChange={(event) => setNote(event.target.value)} className={cn(fieldClasses, "py-2.5")} data-testid={`${own}-reason`} />
          </Field>
          {error ? <Notice tone="danger" role="alert" data-testid={`${own}-error`}>{error}</Notice> : null}
          <div className="flex gap-2 [&>*]:flex-1">
            <ActionButton kind="main" icon="check" busy={busy === "approved"} disabled={Boolean(busy)} onClick={() => setAsking("approved")} data-testid={`${own}-approve`}>
              {t("apply")}
            </ActionButton>
            <ActionButton busy={busy === "rejected"} disabled={Boolean(busy)} onClick={() => setAsking("rejected")} data-testid={`${own}-reject`}>
              {t("reject")}
            </ActionButton>
          </div>
        </form>
      )}

      <div className="flex flex-wrap gap-2 empty:hidden max-md:[&>*]:flex-1">
        {change.shipmentId ? <ActionLink href={href(`/resources/shipments?id=${change.shipmentId}`)} icon="package">{t("openShipment")}</ActionLink> : null}
        {full ? <ActionLink href={full} kind="quiet">{t("openFull")}</ActionLink> : null}
      </div>
      {wide ? (
        <Technical label={kit("technical")}>
          <Facts items={[{ label: t("requestId"), value: change.id, mono: true }, { label: t("shipmentId"), value: change.shipmentId, mono: true }].filter((item) => item.value)} />
        </Technical>
      ) : null}

      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => (open ? undefined : setAsking(null))}
        onConfirm={() => asking && void decide(asking)}
        title={t(asking === "rejected" ? "confirm.rejectTitle" : "confirm.applyTitle")}
        description={t(asking === "rejected" ? "confirm.rejectText" : "confirm.applyText", { number: change.tracking })}
        confirmLabel={t(asking === "rejected" ? "reject" : "apply")}
        cancelLabel={t("confirm.cancel")}
        tone={asking === "rejected" ? "danger" : "default"}
        testIdPrefix={own}
      />
    </div>
  );
}

function Side({ label, strong, children }: { label: string; strong?: boolean; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ui-subtle">{label}</dt>
      <dd className={cn("break-words", strong && "font-semibold")}><bdi>{children}</bdi></dd>
    </div>
  );
}

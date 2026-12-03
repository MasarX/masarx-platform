"use client";

import * as React from "react";
import type { ReviewDecisionOption } from "./review-decision-options";
import { Button } from "./button";
import { Input } from "./input";
import { Select } from "./select";
import { Textarea } from "./textarea";
import { createUiTranslator } from "./i18n";

export type MarketplaceParticipantReviewState = {
  status: "idle" | "error" | "success";
  message?: string;
};

type MarketplaceParticipantReviewFormProps = {
  action: (
    prevState: MarketplaceParticipantReviewState,
    formData: FormData,
  ) => Promise<MarketplaceParticipantReviewState>;
  requestId: string;
  participantTypeKey?: string | null;
  disabled?: boolean;
  disabledMessage?: string;
  defaultInviteRedirectTo?: string | null;
  testIdPrefix: string;
  decisionOptions?: ReviewDecisionOption[];
};

const initialState: MarketplaceParticipantReviewState = { status: "idle" };

export function MarketplaceParticipantReviewForm({
  action,
  requestId,
  participantTypeKey,
  disabled,
  disabledMessage,
  defaultInviteRedirectTo,
  testIdPrefix,
  decisionOptions,
}: MarketplaceParticipantReviewFormProps) {
  const t = createUiTranslator("ui.marketplace.participantReview");
  const [state, formAction, isPending] = React.useActionState(action, initialState);
  const [decision, setDecision] = React.useState("");
  const decisionLabel = (value: string, fallback: string) =>
    decisionOptions?.find((option) => option.value === value)?.label ?? fallback;
  const blockedMessage = disabled
    ? disabledMessage ?? t("blocked")
    : null;
  const inviteHint =
    participantTypeKey === "freelancer_driver"
      ? t("inviteRequired")
      : t("inviteOptional");

  return (
    <form
      action={formAction}
      className="space-y-4"
      data-testid={`${testIdPrefix}-form`}
    >
      <input type="hidden" name="request_id" value={requestId} />
      <input
        type="hidden"
        name="participant_type_key"
        value={participantTypeKey ?? ""}
      />

      <label className="space-y-2 text-sm text-ui-ink">
        <span id={`${testIdPrefix}-decision-label`} className="text-xs uppercase tracking-wide text-ui-muted">
          {t("decision")}
        </span>
        <Select
          name="decision"
          aria-labelledby={`${testIdPrefix}-decision-label`}
          value={decision}
          onChange={(event) => setDecision(event.target.value)}
          disabled={disabled || isPending}
          required
          data-testid={`${testIdPrefix}-decision`}
        >
          <option value="" disabled>
            {t("selectDecision")}
          </option>
          <option value="approved">{decisionLabel("approved", t("approve"))}</option>
          <option value="rejected">{decisionLabel("rejected", t("reject"))}</option>
          <option value="request_additional_docs">{decisionLabel("request_additional_docs", t("requestDocuments"))}</option>
        </Select>
      </label>

      {decision === "request_additional_docs" ? (
        <label className="space-y-2 text-sm text-ui-ink">
          <span id={`${testIdPrefix}-documents-label`} className="text-xs uppercase tracking-wide text-ui-muted">
            {t("documents")}
          </span>
          <Textarea
            name="requested_documents"
            aria-labelledby={`${testIdPrefix}-documents-label`}
            rows={3}
            disabled={disabled || isPending}
            aria-describedby={`${testIdPrefix}-documents-hint`}
            data-testid={`${testIdPrefix}-requested-documents`}
          />
          <span id={`${testIdPrefix}-documents-hint`} className="text-xs text-ui-muted">
            {t("documentsHint")}
          </span>
        </label>
      ) : null}

      <label className="space-y-2 text-sm text-ui-ink">
        <span className="text-xs uppercase tracking-wide text-ui-muted">
          {t("reason")}
        </span>
        <Textarea
          name="reason"
          rows={4}
          placeholder={t("reasonPlaceholder")}
          disabled={disabled || isPending}
          data-testid={`${testIdPrefix}-reason`}
        />
      </label>

      <label className="space-y-2 text-sm text-ui-ink">
        <span className="text-xs uppercase tracking-wide text-ui-muted">
          {t("inviteRedirect")}
        </span>
        <Input
          name="invite_redirect_to"
          type="url"
          defaultValue={defaultInviteRedirectTo ?? ""}
          placeholder={t("inviteRedirectPlaceholder")}
          disabled={disabled || isPending}
          data-testid={`${testIdPrefix}-invite-redirect`}
        />
        <span className="text-xs text-ui-muted">{inviteHint}</span>
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={disabled || isPending}
          data-testid={`${testIdPrefix}-submit`}
        >
          {isPending ? t("applying") : t("apply")}
        </Button>
      </div>

      {blockedMessage ? (
        <div
          className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted"
          data-testid={`${testIdPrefix}-blocked`}
        >
          {blockedMessage}
        </div>
      ) : null}

      {state.status === "error" ? (
        <div
          className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted"
          data-testid={`${testIdPrefix}-error`}
          role="alert"
        >
          {state.message ?? t("failed")}
        </div>
      ) : null}

      {state.status === "success" ? (
        <div
          className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm"
          data-testid={`${testIdPrefix}-success`}
          role="status"
        >
          {state.message ?? t("updated")}
        </div>
      ) : null}
    </form>
  );
}

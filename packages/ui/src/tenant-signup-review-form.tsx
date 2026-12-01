"use client";

import * as React from "react";
import { createUiTranslator } from "./i18n";
import { useToast } from "./use-toast";
import { useUnsavedChangesGuard } from "./use-unsaved-changes";
import type { ReviewDecisionOption } from "./review-decision-options";
import { Button } from "./button";
import { Input } from "./input";
import { Select } from "./select";
import { Textarea } from "./textarea";
import {
  buildScopeMeta,
  reportUiEvent,
  resolveScopeDigest,
  type UiScopeMetaInput,
} from "./reporting";

export type TenantSignupReviewState = {
  status: "idle" | "error" | "success";
  message?: string;
};

type TenantSignupReviewFormProps = {
  action: (
    prevState: TenantSignupReviewState,
    formData: FormData,
  ) => Promise<TenantSignupReviewState>;
  requestId: string;
  disabled?: boolean;
  disabledMessage?: string;
  defaultInviteRedirectTo?: string | null;
  decisionOptions?: ReviewDecisionOption[];
  testIdPrefix: string;
  telemetry?: UiScopeMetaInput | null;
};

const initialState: TenantSignupReviewState = { status: "idle" };
// A URL format sample, the same in every language.
const INVITE_REDIRECT_EXAMPLE = "https://app.example.com/auth/callback";

export function TenantSignupReviewForm({
  action,
  requestId,
  disabled,
  disabledMessage,
  defaultInviteRedirectTo,
  decisionOptions,
  testIdPrefix,
  telemetry,
}: TenantSignupReviewFormProps) {
  const [state, formAction, isPending] = React.useActionState(action, initialState);
  const [dirty, setDirty] = React.useState(false);
  const { toast } = useToast();
  const t = React.useMemo(() => createUiTranslator("ui.tenantSignup.reviewForm"), []);
  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: isPending,
    hasChanges: dirty && state.status !== "success" && !disabled,
    warningMessage: t("unsavedWarning"),
  });
  const blockedMessage = disabled
    ? disabledMessage ?? t("blocked")
    : null;

  const scopeMeta = React.useMemo(
    () =>
      buildScopeMeta({
        settingsResolutionId: telemetry?.settingsResolutionId ?? null,
        scopeType: telemetry?.scopeType ?? null,
        scopeId: telemetry?.scopeId ?? null,
        scopeValue: telemetry?.scopeValue ?? null,
      }),
    [
      telemetry?.settingsResolutionId,
      telemetry?.scopeId,
      telemetry?.scopeType,
      telemetry?.scopeValue,
    ],
  );
  const scopeDigest = React.useMemo(
    () => resolveScopeDigest(telemetry ?? null),
    [telemetry?.settingsResolutionId],
  );
  const lastStatus = React.useRef(state.status);

  React.useEffect(() => {
    if (state.status === "idle" || lastStatus.current === state.status) return;
    lastStatus.current = state.status;
    reportUiEvent({
      type: "ui.tenant_signup.review.result",
      timestamp: new Date().toISOString(),
      name: state.status,
      message: state.status === "error" ? state.message : undefined,
      digest: scopeDigest,
      meta: scopeMeta,
    });
    if (state.status === "success") toast({ tone: "success", title: t("toastSubmitted") });
    if (state.status === "error") toast({ tone: "error", title: t("toastFailed") });
  }, [scopeDigest, scopeMeta, state.message, state.status, t, toast]);

  return (
    <form
      onChange={() => setDirty(true)}
      action={formAction}
      className="space-y-4"
      data-testid={`${testIdPrefix}-form`}
      onSubmit={() => {
        reportUiEvent({
          type: "ui.tenant_signup.review.submit",
          timestamp: new Date().toISOString(),
          name: "submit",
          digest: scopeDigest,
          meta: scopeMeta,
        });
      }}
    >
      <input type="hidden" name="request_id" value={requestId} />
      <label className="space-y-2 text-sm text-ui-ink">
        <span className="text-xs tracking-wide text-ui-muted">
          {t("decision")}
        </span>
        <Select
          name="decision"
          defaultValue=""
          disabled={disabled || isPending}
          required
          data-testid={`${testIdPrefix}-decision`}
        >
          <option value="" disabled>
            {t("selectDecision")}
          </option>
          {decisionOptions?.length ? decisionOptions.map(({ value, label }) => (
            <option key={value} value={value}>{label}</option>
          )) : (
            <>
              <option value="approved">{t("approve")}</option>
              <option value="rejected">{t("reject")}</option>
            </>
          )}
        </Select>
      </label>

      <label className="space-y-2 text-sm text-ui-ink">
        <span className="text-xs tracking-wide text-ui-muted">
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
        <span className="text-xs tracking-wide text-ui-muted">
          {t("inviteRedirect")}
        </span>
        <Input
          name="invite_redirect_to"
          type="url"
          defaultValue={defaultInviteRedirectTo ?? ""}
          placeholder={INVITE_REDIRECT_EXAMPLE}
          disabled={disabled || isPending}
          data-testid={`${testIdPrefix}-invite-redirect`}
        />
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={disabled || isPending}
          data-testid={`${testIdPrefix}-submit`}
        >
          {isPending ? t("applying") : t("apply")}
        </Button>
        <span className="text-xs text-ui-muted">
          {t("approvalNote")}
        </span>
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
        >
          {state.message ?? t("failed")}
        </div>
      ) : null}

      {state.status === "success" ? (
        <div
          className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm"
          data-testid={`${testIdPrefix}-success`}
        >
          {state.message ?? t("updated")}
        </div>
      ) : null}
    </form>
  );
}

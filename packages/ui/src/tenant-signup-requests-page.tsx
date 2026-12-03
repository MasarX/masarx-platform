import "server-only";

import { createUiServerClient } from "@masarx/api/server";
import { UiMe } from "@masarx/api";
import {
  createServerReachableFetch,
  getVerifiedAccessToken,
} from "@masarx/auth/server";
import { getPublicConfig } from "@masarx/config";
import { revalidatePath } from "next/cache";
import { Badge } from "./badge";
import { createUiTranslator } from "./i18n";
import { ResourcePage } from "./resource-page";
import { Section } from "./section";
import {
  TenantSignupReviewForm,
  TenantSignupReviewState,
} from "./tenant-signup-review-form";
import {
  TenantSignupRequestCreateForm,
  type TenantSignupRequestCreateState,
} from "./tenant-signup-request-create-form";
import { formatUiError, normalizeReviewDecisionOptions } from "./utils";
import { hasCapability, resolveCapabilitySet } from "./capabilities";

type SearchParams = Record<string, string | string[] | undefined>;

type TenantSignupRequestsPageProps = {
  appKey: "console" | "portal";
  searchParams: SearchParams;
  appBasePath: string;
  baseHref: string;
  testIdPrefix: string;
  description?: string;
};

const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function firstValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value[0];
  return value;
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : null;
}

// Server actions cannot close over a translator function, so each one creates its own.
const pageTranslator = () => createUiTranslator("ui.tenantSignup.page");

// Values from the tenant signup status and review decision lookups; others keep their humanized key.
const KNOWN_STATUSES = new Set(["pending", "approved", "rejected", "unknown"]);

function statusLabel(value: string, t: ReturnType<typeof pageTranslator>) {
  return KNOWN_STATUSES.has(value)
    ? t(`statuses.${value}`)
    : value.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function normalizeDecision(raw: string): "approved" | "rejected" | "" {
  const value = raw.trim().toLowerCase();
  if (value === "approve" || value === "approved") return "approved";
  if (value === "reject" || value === "rejected") return "rejected";
  return "";
}

function isDisallowedHostedRedirectHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return true;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost")
  );
}

function normalizeHostedUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (isDisallowedHostedRedirectHost(url.hostname)) {
      return null;
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.hash = "";
      return url.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function resolveDefaultInviteRedirect(value: string | null): string | null {
  const explicit = normalizeHostedUrl(value ?? "");
  if (explicit) return explicit;

  const portalBaseUrl = String(process.env.PORTAL_BASE_URL || "").trim();
  if (!portalBaseUrl) return null;
  return normalizeHostedUrl(`${portalBaseUrl.replace(/\/+$/g, "")}/auth/callback`);
}

/**
 * Console organization requests queue page (tenant signup approvals).
 */
export async function TenantSignupRequestsPage({
  appKey,
  searchParams,
  appBasePath,
  baseHref,
  testIdPrefix,
  description,
}: TenantSignupRequestsPageProps) {
  const t = pageTranslator();
  const ui = createUiServerClient();
  // A failed lookup read throws to the route error boundary, never an empty decision list (#1526).
  const decisionRows = await ui.listLookupValues?.("tenant_signup_review_decision");
  const decisionOptions = decisionRows?.length ? normalizeReviewDecisionOptions(
    decisionRows,
  ) : [];
  let me: UiMe | null = null;
  let meError: string | null = null;

  try {
    me = await ui.me();
  } catch (error) {
    meError = formatUiError(error, t("errors.profile"));
  }

  const statusFilter = firstValue(searchParams.status);
  const effectiveSearchParams = statusFilter
    ? searchParams
    : { ...searchParams, status: "pending" };

  const canReview = hasCapability(
    resolveCapabilitySet(me?.capabilities ?? null),
    "tenant_signup_requests.review",
  );
  const canCreate = canReview && me?.access_scope?.scope_type === "platform";

  const reviewTelemetry = me
    ? {
        settingsResolutionId: me.settings_resolution_id ?? null,
        scopeType: me.access_scope?.scope_type ?? null,
        scopeId: me.access_scope?.scope_id ?? null,
        scopeValue: null,
      }
    : null;

  async function submitReview(
    _prevState: TenantSignupReviewState,
    formData: FormData,
  ): Promise<TenantSignupReviewState> {
    "use server";
    const t = pageTranslator();
    const requestId = String(formData.get("request_id") ?? "").trim();
    const decision = normalizeDecision(String(formData.get("decision") ?? ""));
    const reason = String(formData.get("reason") ?? "").trim();
    const inviteRedirectRaw = String(formData.get("invite_redirect_to") ?? "").trim();

    if (!uuidRegex.test(requestId)) {
      return { status: "error", message: t("errors.invalidRequestId") };
    }

    if (!decision) {
      return { status: "error", message: t("errors.invalidDecision") };
    }

    const inviteRedirectTo = normalizeHostedUrl(inviteRedirectRaw);
    if (inviteRedirectRaw && !inviteRedirectTo) {
      return {
        status: "error",
        message: t("errors.inviteRedirectInvalid"),
      };
    }
    if (decision === "approved" && !inviteRedirectTo) {
      return {
        status: "error",
        message: t("errors.inviteRedirectRequired"),
      };
    }

    let supabaseUrl = "";
    try {
      supabaseUrl = getPublicConfig().supabaseUrl;
    } catch {
      return { status: "error", message: t("errors.serviceUnavailable") };
    }

    if (!supabaseUrl) {
      return { status: "error", message: t("errors.serviceUnavailable") };
    }

    const { accessToken, error: sessionError } =
      await getVerifiedAccessToken({ allowCookieSet: false });

    if (sessionError || !accessToken) {
      return {
        status: "error",
        message: t("errors.signInAgain"),
      };
    }

    const endpoint = `${supabaseUrl.replace(/\/+$/g, "")}/functions/v1/tenant-signup-review`;
    const serverFetch = createServerReachableFetch(supabaseUrl) ?? fetch;

    let response: Response;
    try {
      response = await serverFetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          request_id: requestId,
          decision,
          reason: reason || null,
          invite_redirect_to: inviteRedirectTo,
          metadata: {
            source: "console.organizations.requests",
            app_base_path: appBasePath,
          },
        }),
      });
    } catch (error) {
      return {
        status: "error",
        message: formatUiError(error, t("errors.sendFailed")),
      };
    }

    const payload = await response.json().catch(() => null);
    const payloadRecord = payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : null;

    if (!response.ok || payloadRecord?.ok === false) {
      const err = payloadRecord?.error && typeof payloadRecord.error === "object"
        ? (payloadRecord.error as Record<string, unknown>)
        : null;
      const fallback = response.status === 401
        ? t("errors.signInAgain")
        : response.status === 403
          ? t("errors.reviewForbidden")
          : t("errors.reviewFailed");
      const message = response.status >= 500 || response.status === 401 || response.status === 403
        ? fallback
        : formatUiError(err?.message, fallback);
      return { status: "error", message };
    }

    revalidatePath(baseHref);
    return {
      status: "success",
      message: decision === "approved"
        ? t("messages.approved")
        : t("messages.rejected"),
    };
  }

  async function submitCreate(
    _prevState: TenantSignupRequestCreateState,
    formData: FormData,
  ): Promise<TenantSignupRequestCreateState> {
    "use server";
    const t = pageTranslator();
    const email = String(formData.get("email") ?? "").trim().toLowerCase();
    const fullName = String(formData.get("full_name") ?? "").trim();
    const organizationName = String(formData.get("organization_name") ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !fullName || !organizationName) {
      return { status: "error", message: t("errors.createInvalid") };
    }
    const { accessToken, error } = await getVerifiedAccessToken({ allowCookieSet: false });
    if (error || !accessToken) {
      return { status: "error", message: t("errors.createSession") };
    }
    try {
      // The RPC reasserts the current platform reviewer; no actor or tenant scope comes from the form.
      const result = await createUiServerClient().rpc<Record<string, unknown>>(
        "tenant_signup_request_create_reviewer_v1",
        {
          p_input: {
            email,
            full_name: fullName,
            organization_name: organizationName,
            organization_slug: String(formData.get("organization_slug") ?? "").trim() || null,
            website_url: String(formData.get("website_url") ?? "").trim() || null,
            phone: String(formData.get("phone") ?? "").trim() || null,
            notes: String(formData.get("notes") ?? "").trim() || null,
            locale: String(formData.get("locale") ?? "").trim() || null,
          },
        },
      );
      const requestId = typeof result?.id === "string" ? result.id : "";
      const status = typeof result?.status === "string" ? result.status : "";
      if (result?.ok !== true || !uuidRegex.test(requestId) || !["pending", "approved", "rejected"].includes(status)
        || (status !== "pending" && result.deduped !== true)) {
        const failure = result?.error && typeof result.error === "object"
          ? (result.error as Record<string, unknown>)
          : null;
        return { status: "error", message: typeof failure?.code === "string" ? failure.code : t("errors.createFailed") };
      }
      revalidatePath(baseHref);
      const params = new URLSearchParams({ id: requestId, status });
      return {
        status: "success",
        message: result.deduped === true
          ? t("messages.reused", { status })
          : t("messages.queued"),
        requestHref: `${baseHref}?${params.toString()}`,
      };
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("errors.creationFailed")) };
    }
  }

  return (
    <div className="space-y-6">
      {canCreate ? (
        <Section title={t("create.title")} description={t("create.description")}>
          <TenantSignupRequestCreateForm action={submitCreate} testIdPrefix={`${testIdPrefix}-create`} />
        </Section>
      ) : null}
      <ResourcePage
      appKey={appKey}
      resourceKey="tenant_signup_requests"
      searchParams={effectiveSearchParams}
      appBasePath={appBasePath}
      baseHref={baseHref}
      description={
        description ??
        t("description")
      }
      testIdPrefix={testIdPrefix}
      renderDetailFooter={({ detail, detailError, detailId }) => {
        if (!detail || detailError) return null;

        const status = stringValue(detail.status) ?? "unknown";
        const decision = stringValue(detail.review_decision);
        const reviewedAt = stringValue(detail.reviewed_at);
        const reviewedBy = stringValue(detail.reviewed_by);
        const reviewReason = stringValue(detail.review_reason);
        const lastErrorCode = stringValue(detail.last_error_code);
        const lastErrorMessage = stringValue(detail.last_error_message);
        const inviteEmailSentAt = stringValue(detail.invite_email_sent_at);
        const defaultInviteRedirectTo = resolveDefaultInviteRedirect(
          stringValue(detail.invite_redirect_to),
        );

        const isPending = status === "pending";

        let blockedMessage: string | undefined;
        if (!canReview) {
          blockedMessage = meError
            ? t("blocked.reviewerContext", { error: meError })
            : t("blocked.noPermission");
        } else if (!isPending) {
          blockedMessage = t("blocked.notPending");
        }

        return (
          <Section
            title={t("review.title")}
            description={t("review.description")}
            collapsible
            collapseKey="tenant-signup-requests.review"
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm text-ui-muted">
                <span>{t("review.status")}</span>
                <Badge tone={isPending ? "neutral" : "accent"}>{statusLabel(status, t)}</Badge>
                {decision ? <Badge tone="accent">{statusLabel(decision, t)}</Badge> : null}
                {reviewedBy ? <span className="text-xs">{t("review.reviewer", { value: reviewedBy })}</span> : null}
                {reviewedAt ? <span className="text-xs">{t("review.reviewedAt", { value: reviewedAt })}</span> : null}
                {inviteEmailSentAt ? <span className="text-xs">{t("review.inviteSent", { value: inviteEmailSentAt })}</span> : null}
              </div>

              {reviewReason ? (
                <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-xs text-ui-muted">
                  {t("review.reason", { value: reviewReason })}
                </div>
              ) : null}

              {lastErrorCode || lastErrorMessage ? (
                <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-xs text-ui-muted">
                  {t("review.lastAttempt", { message: formatUiError(lastErrorMessage, t("review.lastAttemptFallback")) })}
                </div>
              ) : null}

              <TenantSignupReviewForm
                decisionOptions={decisionOptions}
                action={submitReview}
                requestId={detailId}
                disabled={Boolean(blockedMessage)}
                disabledMessage={blockedMessage}
                defaultInviteRedirectTo={defaultInviteRedirectTo}
                testIdPrefix={`${testIdPrefix}-review`}
                telemetry={reviewTelemetry}
              />
            </div>
          </Section>
        );
      }}
      />
    </div>
  );
}

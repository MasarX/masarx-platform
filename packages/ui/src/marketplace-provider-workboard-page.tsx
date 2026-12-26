import "server-only";

import Link from "next/link";
import { revalidatePath } from "next/cache";
import { createUiServerClient } from "@masarx/api/server";
import { getUiDefaults } from "@masarx/config";
import { readCapabilities, requireCapabilityRead } from "./capabilities";
import { Badge } from "./badge";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import { MarketplaceActionForm, MarketplaceActionFormState } from "./marketplace-action-form";
import {
  jsonTextareaValue,
  normalizeArray,
  normalizeObject,
  parseJsonValue,
  stringValue,
} from "./marketplace-page-utils";
import { formatUiError } from "./utils";
import { labelFromKey } from "./resource-query";
import { createUiTranslator } from "./i18n";
import { formatDateTimeRange } from "./pickup-operations-utils";

type MarketplaceProviderWorkboardPageProps = {
  appBasePath: string;
  baseHref: string;
  testIdPrefix: string;
};

// Server actions cannot close over a translator function, so each one creates its own.
const workboardTranslator = () => createUiTranslator("ui.marketplace.providerWorkboard");

function parseProofRequirements(value: FormDataEntryValue | null) {
  return String(value ?? "").split(/[,\n]/u).map((entry) => entry.trim()).filter(Boolean);
}

export async function MarketplaceProviderWorkboardPage({
  appBasePath,
  baseHref,
  testIdPrefix,
}: MarketplaceProviderWorkboardPageProps) {
  const t = workboardTranslator();
  // Strings shared with other marketplace pages are kept once under ui.marketplace.
  const tMarketplace = createUiTranslator("ui.marketplace");
  const ui = createUiServerClient();
  // A failed read throws to the route error boundary (shared error state with retry), never empty lists (#1526).
  const workboard = await ui.marketplaceProviderWorkboard();
  const workboardRecord = normalizeObject(workboard);
  const provider = normalizeObject(workboardRecord?.participant_profile);
  const requests = normalizeArray(workboardRecord?.visible_requests);
  const awards = normalizeArray(workboardRecord?.awards);
  const contracts = normalizeArray(workboardRecord?.contracts);
  const workPackages = normalizeArray(workboardRecord?.work_packages);
  const availabilityWindows = normalizeArray(workboardRecord?.availability_windows);
  const lookupValues = async (category: string) =>
    (await ui.listLookupValues?.(category)) ?? [];
  // Only fills in a form, so a person who may not read the setting starts with an empty currency.
  const organizationCurrency = async () => {
    try {
      const value = (await ui.settingValue("tenant_currency"))?.iso_code;
      return typeof value === "string" ? value.trim() : "";
    } catch {
      return "";
    }
  };
  const [currencies, serviceLevels, rateBases, ownCurrency, identity] = await Promise.all([
    lookupValues("currency"),
    lookupValues("service_level"),
    lookupValues("marketplace_rate_basis"),
    organizationCurrency(),
    availabilityWindows.length ? readCapabilities(ui) : null,
  ]);
  const { locale } = getUiDefaults();
  const me = identity ? requireCapabilityRead(identity).me : null;
  const availabilityTimeZone = me?.timezone ?? "UTC";
  const hasOfferLookups = currencies.length > 0 && serviceLevels.length > 0 && rateBases.length > 0;

  function lookupSelect(name: string, label: string, rows: typeof currencies, preferred = "") {
    return {
      name, label, kind: "select" as const, required: true,
      options: rows.map(({ value, label }) => ({ value, label })),
      defaultValue: (rows.find((row) => row.value === preferred) ?? rows.find((row) => row.is_default) ?? rows[0])?.value,
    };
  }

  async function upsertAvailability(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = workboardTranslator();
    const capacityResult = parseJsonValue(String(formData.get("capacity_json") ?? "{}"), {});
    if (!capacityResult.ok) return { status: "error", message: capacityResult.message };
    try {
      const result = await createUiServerClient().marketplaceAvailabilityUpsert({
        startsAt: String(formData.get("starts_at") ?? ""),
        endsAt: String(formData.get("ends_at") ?? ""),
        availabilityStatus: String(formData.get("availability_status") ?? "available"),
        capacity: normalizeObject(capacityResult.value) ?? {},
        metadata: { source: "portal.marketplace.provider.availability" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("errors.availabilityFailed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("errors.availabilityFailed")) };
    }
    return { status: "success", message: t("success.availabilitySaved") };
  }

  async function submitOffer(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = workboardTranslator();
    const requestId = String(formData.get("request_id") ?? "").trim();
    const termsResult = parseJsonValue(String(formData.get("terms_json") ?? "{}"), {});
    if (!termsResult.ok) return { status: "error", message: termsResult.message };
    const pricingResult = parseJsonValue(String(formData.get("pricing_json") ?? "{}"), {});
    if (!pricingResult.ok) return { status: "error", message: pricingResult.message };
    let terms = normalizeObject(termsResult.value) ?? {};
    let pricing = normalizeObject(pricingResult.value) ?? {};
    if (formData.has("pricing_amount")) {
      const rawAmount = String(formData.get("pricing_amount") ?? "").trim();
      const amount = Number(rawAmount);
      const currency = String(formData.get("pricing_currency") ?? "").trim();
      const rateBasis = String(formData.get("rate_basis") ?? "").trim();
      const serviceLevel = String(formData.get("service_level") ?? "").trim();
      if (!rawAmount || !Number.isFinite(amount) || amount < 0) {
        return { status: "error", message: t("errors.invalidPrice") };
      }
      if (!currencies.some((row) => row.value === currency) ||
          !rateBases.some((row) => row.value === rateBasis) ||
          !serviceLevels.some((row) => row.value === serviceLevel)) {
        return { status: "error", message: t("errors.invalidLookups") };
      }
      const requirements = parseProofRequirements(formData.get("proof_requirements"));
      const notes = String(formData.get("terms_notes") ?? "").trim();
      terms = {
        service_level: serviceLevel,
        ...(requirements.length ? { proof_requirements: requirements } : {}),
        ...(notes ? { notes } : {}),
      };
      pricing = { amount, currency, rate_basis: rateBasis };
    }
    try {
      const result = await createUiServerClient().marketplaceSubmitOffer({
        requestId,
        message: String(formData.get("message") ?? "").trim() || null,
        terms,
        pricing,
        metadata: { source: "portal.marketplace.provider.offer" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("errors.offerFailed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("errors.offerFailed")) };
    }
    return { status: "success", message: t("success.offerSubmitted") };
  }

  async function respondToAward(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = workboardTranslator();
    try {
      const result = await createUiServerClient().marketplaceRespondToAward({
        awardId: String(formData.get("award_id") ?? "").trim(),
        decision: String(formData.get("decision") ?? "").trim(),
        metadata: { source: "portal.marketplace.provider.award_response" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("errors.awardResponseFailed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("errors.awardResponseFailed")) };
    }
    revalidatePath(`${appBasePath}/marketplace/contracts`);
    return { status: "success", message: t("success.awardRecorded") };
  }

  async function completeWorkPackage(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = workboardTranslator();
    const proofResult = parseJsonValue(String(formData.get("proof_json") ?? "{}"), {});
    if (!proofResult.ok) return { status: "error", message: proofResult.message };
    let proof = normalizeObject(proofResult.value) ?? {};
    if (formData.has("proof_quality") || formData.has("feedback_score")) {
      const quality = Number(String(formData.get("proof_quality") ?? "").trim());
      const feedback = Number(String(formData.get("feedback_score") ?? "").trim());
      if (!Number.isInteger(quality) || quality < 1 || quality > 5) {
        return { status: "error", message: quality > 5 ? t("errors.proofQualityMax") : t("errors.proofQualityRange") };
      }
      if (!Number.isInteger(feedback) || feedback < 1 || feedback > 5) {
        return { status: "error", message: t("errors.feedbackRange") };
      }
      const requirements = parseProofRequirements(formData.get("proof_requirements"));
      const notes = String(formData.get("completion_notes") ?? "").trim();
      proof = {
        proof_quality: quality,
        feedback_score: feedback,
        ...(requirements.length ? { proof_requirements: requirements } : {}),
        ...(notes ? { notes } : {}),
      };
    }
    try {
      const result = await createUiServerClient().marketplaceCompleteWorkPackage({
        workPackageId: String(formData.get("work_package_id") ?? "").trim(),
        proof,
        metadata: { source: "portal.marketplace.provider.complete" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("errors.completionFailed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("errors.completionFailed")) };
    }
    return { status: "success", message: t("success.completionRecorded") };
  }

  return (
    <div className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
      <PageHeader
        title={stringValue(provider?.display_name) ?? t("title")}
        description={t("description")}
      />

      <Section title={t("availability.title")} collapsible={false}>
        <div className="grid gap-4 lg:grid-cols-[1fr,1fr]">
          <MarketplaceActionForm
            action={upsertAvailability}
            submitLabel={t("availability.submit")}
            testIdPrefix={`${testIdPrefix}-availability`}
            fields={[
              { name: "starts_at", label: t("fields.startsAt"), kind: "datetime-local", required: true },
              { name: "ends_at", label: t("fields.endsAt"), kind: "datetime-local", required: true },
              {
                name: "availability_status",
                label: t("fields.status"),
                kind: "select",
                defaultValue: "available",
                options: [
                  { label: t("availability.statusAvailable"), value: "available" },
                  { label: t("availability.statusUnavailable"), value: "unavailable" },
                  { label: t("availability.statusReserved"), value: "reserved" },
                ],
              },
              { name: "capacity_json", label: t("fields.capacityJson"), kind: "textarea", rows: 4, defaultValue: "{\"shipments\": 20}" },
            ]}
          />
          <div className="grid gap-3">
            {availabilityWindows.length === 0 ? (
              <div className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                {t("availability.empty")}
              </div>
            ) : (
              availabilityWindows.map((window) => (
                <div key={stringValue(window.id) ?? "availability"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                  <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                    <Badge>{labelFromKey(stringValue(window.availability_status) ?? "available")}</Badge>
                  </div>
                  <div className="mt-3">
                    <bdi>{formatDateTimeRange(window.starts_at, window.ends_at, locale, availabilityTimeZone) ?? "—"}</bdi>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </Section>

      <Section title={t("requests.title")} collapsible={false}>
        {requests.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("requests.empty")}</div>
        ) : (
          <div className="grid gap-4">
            {requests.map((request) => {
              const requestId = stringValue(request.id) ?? "";
              return (
                <div key={requestId} className="grid gap-4 rounded-2xl border border-ui-border bg-ui-surface/60 p-4 lg:grid-cols-[1.1fr,0.9fr]">
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{labelFromKey(stringValue(request.status) ?? "published")}</Badge>
                      {stringValue(request.request_kind_key) ? <Badge>{labelFromKey(String(request.request_kind_key))}</Badge> : null}
                    </div>
                    <div className="text-sm font-medium text-ui-ink">{stringValue(request.title) ?? requestId}</div>
                    <div className="text-sm text-ui-muted">{stringValue(request.summary) ?? tMarketplace("requestWorkspace.noSummary")}</div>
                  </div>
                  <MarketplaceActionForm
                    action={submitOffer}
                    submitLabel={t("requests.submitOffer")}
                    testIdPrefix={`${testIdPrefix}-offer-${requestId}`}
                    fields={[
                      { name: "request_id", kind: "hidden", defaultValue: requestId },
                      { name: "message", label: t("fields.message"), kind: "textarea", rows: 3, placeholder: t("fields.messagePlaceholder") },
                      ...(hasOfferLookups ? [
                        { name: "pricing_amount", label: t("fields.amount"), kind: "text" as const, required: true },
                        lookupSelect("pricing_currency", t("fields.currency"), currencies, ownCurrency),
                        lookupSelect("rate_basis", t("fields.rateBasis"), rateBases),
                        lookupSelect("service_level", t("fields.serviceLevel"), serviceLevels),
                        { name: "proof_requirements", label: t("fields.proofRequirements"), kind: "textarea" as const },
                        { name: "terms_notes", label: t("fields.termsNotes"), kind: "textarea" as const },
                      ] : [
                        { name: "terms_json", label: t("fields.termsJson"), kind: "textarea" as const, rows: 4, defaultValue: jsonTextareaValue({ service_level: "same_day" }) },
                        { name: "pricing_json", label: t("fields.pricingJson"), kind: "textarea" as const, rows: 4, defaultValue: jsonTextareaValue({ amount: 0, currency: ownCurrency }) },
                      ]),
                    ]}
                  />
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title={t("awards.title")} collapsible={false}>
        {awards.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("awards.empty")}</div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {awards.map((award) => {
              const awardId = stringValue(award.id) ?? "";
              return (
                <div key={awardId} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4">
                  <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                    <Badge>{labelFromKey(stringValue(award.status) ?? "pending_acceptance")}</Badge>
                  </div>
                  <div className="mt-3 text-sm text-ui-muted">{stringValue(award.award_reason) ?? t("awards.noReason")}</div>
                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <MarketplaceActionForm
                      action={respondToAward}
                      submitLabel={t("awards.accept")}
                      testIdPrefix={`${testIdPrefix}-award-accept-${awardId}`}
                      fields={[
                        { name: "award_id", kind: "hidden", defaultValue: awardId },
                        { name: "decision", kind: "hidden", defaultValue: "accepted" },
                      ]}
                    />
                    <MarketplaceActionForm
                      action={respondToAward}
                      submitLabel={t("awards.reject")}
                      testIdPrefix={`${testIdPrefix}-award-reject-${awardId}`}
                      fields={[
                        { name: "award_id", kind: "hidden", defaultValue: awardId },
                        { name: "decision", kind: "hidden", defaultValue: "rejected" },
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title={t("work.title")} collapsible={false}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="grid gap-3">
            {contracts.length === 0 ? (
              <div className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                {t("work.noContracts")}
              </div>
            ) : (
              contracts.map((contract) => {
                const contractId = stringValue(contract.id) ?? "";
                return (
                  <div key={contractId} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{labelFromKey(stringValue(contract.status) ?? "active")}</Badge>
                    </div>
                    <div className="mt-3">
                      <Link className="text-sm font-medium text-ui-ink underline-offset-4 hover:underline" href={`${appBasePath}/marketplace/contracts/${contractId}`}>
                        {tMarketplace("requestWorkspace.contracts.open")}
                      </Link>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <div className="grid gap-4">
            {workPackages.length === 0 ? (
              <div className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                {t("work.noWorkPackages")}
              </div>
            ) : (
              workPackages.map((workPackage) => {
                const workPackageId = stringValue(workPackage.id) ?? "";
                return (
                  <div key={workPackageId} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{labelFromKey(stringValue(workPackage.status) ?? "ready")}</Badge>
                    </div>
                    <div className="mt-4">
                      <MarketplaceActionForm
                        action={completeWorkPackage}
                        submitLabel={t("work.markComplete")}
                        testIdPrefix={`${testIdPrefix}-complete-${workPackageId}`}
                        fields={[
                          { name: "work_package_id", kind: "hidden", defaultValue: workPackageId },
                          ...(hasOfferLookups ? [
                            { name: "proof_requirements", label: t("fields.proofRequirements"), kind: "textarea" as const },
                            { name: "proof_quality", label: t("fields.proofQuality"), defaultValue: "5", required: true },
                            { name: "feedback_score", label: t("fields.feedbackScore"), defaultValue: "5", required: true },
                            { name: "completion_notes", label: t("fields.completionNotes"), kind: "textarea" as const },
                          ] : [
                            { name: "proof_json", label: t("fields.proofJson"), kind: "textarea" as const, rows: 4, defaultValue: jsonTextareaValue({ proof_quality: 5, feedback_score: 5 }) },
                          ]),
                        ]}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}

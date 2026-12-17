import "server-only";

import Link from "next/link";
import { revalidatePath } from "next/cache";
import { createUiServerClient } from "@masarx/api/server";
import { Badge } from "./badge";
import { Button } from "./button";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import { createUiTranslator } from "./i18n";
import { MarketplaceActionForm, MarketplaceActionFormState } from "./marketplace-action-form";
import {
  jsonTextareaValue,
  marketplaceOrganizationLabel,
  normalizeArray,
  normalizeObject,
  parseJsonValue,
  stringValue,
} from "./marketplace-page-utils";
import { labelFromKey } from "./resource-query";
import { formatReferenceValue } from "./resource-utils";
import { formatUiError } from "./utils";
import { scrollRegionProps, scrollRowPosition } from "./scroll-region";

type MarketplaceRequestWorkspacePageProps = {
  appBasePath: string;
  requestsHref: string;
  requestId: string;
  testIdPrefix: string;
  actionSourcePrefix?: string;
};

function renderJson(value: unknown, label: string, row?: string) {
  return (
    <pre {...scrollRegionProps(label, "overflow-x-auto rounded-xl border border-ui-border bg-ui-surface/60 p-3 text-xs text-ui-muted", row)}>
      {JSON.stringify(value ?? {}, null, 2)}
    </pre>
  );
}

function friendlyLabel(value: unknown) {
  const raw = stringValue(value);
  return raw ? labelFromKey(raw) : null;
}

type LookupOption = { value: string; label: string; isDefault: boolean };

function normalizeLookupOptions(value: unknown): LookupOption[] {
  if (!Array.isArray(value)) return [];
  const options: LookupOption[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = normalizeObject(entry);
    const optionValue = stringValue(record?.value);
    if (!optionValue || seen.has(optionValue)) continue;
    seen.add(optionValue);
    options.push({
      value: optionValue,
      label: stringValue(record?.label) ?? friendlyLabel(optionValue) ?? optionValue,
      isDefault: Boolean(record?.is_default),
    });
  }
  return options;
}

function resolveLookupLabel(options: LookupOption[], value: unknown) {
  const normalized = stringValue(value);
  if (!normalized) return null;
  return options.find((option) => option.value === normalized)?.label ?? friendlyLabel(normalized);
}

function buildReleaseStateOptions(options: LookupOption[], currentValue: string | null) {
  if (!currentValue || options.some((option) => option.value === currentValue)) {
    return options;
  }
  return [
    {
      value: currentValue,
      label: resolveLookupLabel(options, currentValue) ?? currentValue,
      isDefault: options.length === 0,
    },
    ...options,
  ];
}

function resolveReleaseStateValue(options: LookupOption[], currentValue: string | null) {
  if (currentValue) return currentValue;
  return options.find((option) => option.isDefault)?.value ?? options[0]?.value ?? "";
}

function supplierLabel(row: Record<string, unknown>) {
  return marketplaceOrganizationLabel(
    row.supplier_display_name, row.supplier_organization_name, row.supplier_organization_slug,
  );
}

const NAMESPACE = "ui.marketplace.requestWorkspace";

function workPackageLabel(row: Record<string, unknown>, t: ReturnType<typeof createUiTranslator>) {
  const summary = normalizeObject(row.summary);
  const title = stringValue(row.label ?? row.title) ?? stringValue(summary?.title ?? summary?.label);
  const id = stringValue(row.id);
  return title ?? (id ? t("workPackages.reference", { reference: formatReferenceValue(id) }) : t("workPackages.label"));
}

export async function MarketplaceRequestWorkspacePage({
  appBasePath,
  requestsHref,
  requestId,
  testIdPrefix,
  actionSourcePrefix = "portal.marketplace.request_workspace",
}: MarketplaceRequestWorkspacePageProps) {
  const ui = createUiServerClient();
  const [workspace, releaseStateLookupRows] = await Promise.all([
    // Failed reads throw to the route error boundary (retry); an ok:false reply keeps the unavailable state (#1526).
    ui.marketplaceRequestWorkspace({ requestId }),
    ui.listLookupValues("marketplace_request_release_state"),
  ]);
  const workspaceRecord = normalizeObject(workspace);
  const workspaceError = normalizeObject(workspaceRecord?.error);
  const request = normalizeObject(workspaceRecord?.request);
  const requestKind = normalizeObject(workspaceRecord?.request_kind);
  const offers = normalizeArray(workspaceRecord?.offers);
  const contracts = normalizeArray(workspaceRecord?.contracts);
  const workPackages = normalizeArray(workspaceRecord?.work_packages);
  const disputes = normalizeArray(workspaceRecord?.disputes);
  const privatePool = normalizeArray(workspaceRecord?.private_pool_memberships);
  const t = createUiTranslator(NAMESPACE);

  // Server actions cannot capture the render translator, so each action creates its own.
  async function releaseRequest(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    const releaseState = String(formData.get("release_state") ?? "").trim();
    try {
      const result = await createUiServerClient().marketplaceRequestRelease({
        requestId,
        releaseState,
        metadata: { source: `${actionSourcePrefix}.release` },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("release.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("release.failed")) };
    }
    revalidatePath(requestsHref);
    return { status: "success", message: t("release.updated", { releaseState }) };
  }

  async function counterOffer(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    const offerId = String(formData.get("offer_id") ?? "").trim();
    const termsResult = parseJsonValue(String(formData.get("terms_json") ?? "{}"), {});
    if (!termsResult.ok) return { status: "error", message: termsResult.message };
    const pricingResult = parseJsonValue(String(formData.get("pricing_json") ?? "{}"), {});
    if (!pricingResult.ok) return { status: "error", message: pricingResult.message };
    try {
      const result = await createUiServerClient().marketplaceOfferCounter({
        offerId,
        message: String(formData.get("message") ?? "").trim() || null,
        terms: normalizeObject(termsResult.value) ?? {},
        pricing: normalizeObject(pricingResult.value) ?? {},
        metadata: { source: `${actionSourcePrefix}.counter` },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("counter.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("counter.failed")) };
    }
    return { status: "success", message: t("counter.submitted") };
  }

  async function awardOffer(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    const offerId = String(formData.get("offer_id") ?? "").trim();
    const termsResult = parseJsonValue(String(formData.get("award_terms_json") ?? "{}"), {});
    if (!termsResult.ok) return { status: "error", message: termsResult.message };
    try {
      const result = await createUiServerClient().marketplaceAwardOffer({
        offerId,
        awardReason: String(formData.get("award_reason") ?? "").trim() || null,
        awardTerms: normalizeObject(termsResult.value) ?? {},
        metadata: { source: `${actionSourcePrefix}.award` },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("award.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("award.failed")) };
    }
    revalidatePath(`${appBasePath}/marketplace/contracts`);
    return { status: "success", message: t("award.awarded") };
  }

  if (!workspaceRecord || workspaceRecord.ok === false || !request) {
    return (
      <div className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
        <PageHeader
          title={t("unavailable.title")}
          description={t("unavailable.description")}
        />
        <Section title={t("unavailable.section")} collapsible={false}>
          <div className="rounded-2xl border border-ui-border bg-ui-surface/80 p-4 text-sm text-ui-muted">
            {formatUiError(workspaceError, t("unavailable.fallback"))}
          </div>
          <Button asChild variant="soft" size="sm" className="mt-4">
            <a href={requestsHref} data-testid={`${testIdPrefix}-unavailable-back`}>{t("unavailable.back")}</a>
          </Button>
        </Section>
      </div>
    );
  }

  const title = stringValue(request.title) ?? requestId;
  const status = friendlyLabel(request.status) ?? t("unknownStatus");
  const releaseStateLookupOptions = buildReleaseStateOptions(
    normalizeLookupOptions(releaseStateLookupRows),
    stringValue(request.release_state),
  );
  const releaseState = resolveReleaseStateValue(
    releaseStateLookupOptions,
    stringValue(request.release_state),
  );
  const releaseStateLabel = resolveLookupLabel(releaseStateLookupOptions, releaseState);
  const requestKindLabel = stringValue(requestKind?.label) ?? friendlyLabel(request.request_kind_key);

  return (
    <div className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
      <PageHeader
        title={title}
        description={t("description")}
      />

      <Section title={t("sections.overview")} collapsible={false}>
        <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
          <Badge>{status}</Badge>
          {requestKindLabel ? <Badge>{requestKindLabel}</Badge> : null}
          {releaseStateLabel ? <Badge>{releaseStateLabel}</Badge> : null}
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="text-sm text-ui-muted">{stringValue(request.summary) ?? t("noSummary")}</div>
            {renderJson(request.request_details, t("sections.overview"))}
          </div>
          <MarketplaceActionForm
            action={releaseRequest}
            submitLabel={t("release.submit")}
            testIdPrefix={`${testIdPrefix}-release`}
            fields={[
              {
                name: "release_state",
                label: t("release.stateLabel"),
                kind: "select",
                defaultValue: releaseState,
                options: releaseStateLookupOptions.map(({ label, value }) => ({ label, value })),
              },
            ]}
          />
        </div>
      </Section>

      <Section title={t("sections.privatePool")} collapsible={false}>
        {privatePool.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("privatePool.empty")}</div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {privatePool.map((entry) => (
              <div key={`${requestId}-${stringValue(entry.supplier_organization_id) ?? "pool"}`} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                <div className="font-medium text-ui-ink">{t("privatePool.supplierOrganization")}</div>
                <div>{supplierLabel(entry) ?? t("privatePool.unknownSupplier")}</div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title={t("sections.offers")} collapsible={false}>
        {offers.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("offers.empty")}</div>
        ) : (
          <div className="grid gap-4">
            {offers.map((offer, index) => {
              const offerId = stringValue(offer.id) ?? "offer";
              const supplier = supplierLabel(offer);
              return (
                <div key={offerId} className="grid gap-4 rounded-2xl border border-ui-border bg-ui-surface/60 p-4 lg:grid-cols-[1.1fr,0.9fr,0.9fr]">
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{friendlyLabel(offer.status) ?? t("offers.statusFallback")}</Badge>
                      {supplier ? <Badge>{supplier}</Badge> : null}
                    </div>
                    <div className="text-sm text-ui-muted">{stringValue(offer.message) ?? t("offers.noMessage")}</div>
                    {renderJson(offer.pricing, t("counter.pricingLabel"), scrollRowPosition(index + 1, offers.length))}
                  </div>
                  <MarketplaceActionForm
                    action={counterOffer}
                    submitLabel={t("counter.submit")}
                    testIdPrefix={`${testIdPrefix}-counter-${offerId}`}
                    fields={[
                      { name: "offer_id", kind: "hidden", defaultValue: offerId },
                      { name: "message", label: t("counter.messageLabel"), kind: "textarea", rows: 3, placeholder: t("counter.messagePlaceholder") },
                      { name: "terms_json", label: t("counter.termsLabel"), kind: "textarea", rows: 4, defaultValue: jsonTextareaValue(offer.terms) },
                      { name: "pricing_json", label: t("counter.pricingLabel"), kind: "textarea", rows: 4, defaultValue: jsonTextareaValue(offer.pricing) },
                    ]}
                  />
                  <MarketplaceActionForm
                    action={awardOffer}
                    submitLabel={t("award.submit")}
                    testIdPrefix={`${testIdPrefix}-award-${offerId}`}
                    fields={[
                      { name: "offer_id", kind: "hidden", defaultValue: offerId },
                      { name: "award_reason", label: t("award.reasonLabel"), placeholder: t("award.reasonPlaceholder") },
                      { name: "award_terms_json", label: t("award.termsLabel"), kind: "textarea", rows: 4, defaultValue: jsonTextareaValue(offer.terms) },
                    ]}
                  />
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title={t("sections.contracts")} collapsible={false}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("contracts.heading")}</div>
            {contracts.length === 0 ? (
              <div className="text-sm text-ui-muted">{t("contracts.empty")}</div>
            ) : (
              contracts.map((contract) => {
                const contractId = stringValue(contract.id) ?? "";
                return (
                  <div key={contractId} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{friendlyLabel(contract.status) ?? t("contracts.statusFallback")}</Badge>
                      {friendlyLabel(contract.settlement_mode_key) ? <Badge>{friendlyLabel(contract.settlement_mode_key)}</Badge> : null}
                    </div>
                    <div className="mt-3">
                      <Link className="text-sm font-medium text-ui-ink underline-offset-4 hover:underline" href={`${appBasePath}/marketplace/contracts/${contractId}`}>
                        {t("contracts.open")}
                      </Link>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <div className="space-y-3">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("workPackages.heading")}</div>
            {workPackages.length === 0 ? (
              <div className="text-sm text-ui-muted">{t("workPackages.empty")}</div>
            ) : (
              workPackages.map((workPackage) => (
                <div key={stringValue(workPackage.id) ?? "wp"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                  <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                    <Badge>{friendlyLabel(workPackage.status) ?? t("workPackages.statusFallback")}</Badge>
                    {friendlyLabel(workPackage.materializer_key) ? <Badge>{friendlyLabel(workPackage.materializer_key)}</Badge> : null}
                  </div>
                  <div className="mt-3">{workPackageLabel(workPackage, t)}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </Section>

      <Section title={t("sections.disputes")} collapsible={false}>
        {disputes.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("disputes.empty")}</div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {disputes.map((dispute) => (
              <div key={stringValue(dispute.id) ?? "dispute"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                  <Badge>{friendlyLabel(dispute.status) ?? t("disputes.statusFallback")}</Badge>
                  {friendlyLabel(dispute.category) ? <Badge>{friendlyLabel(dispute.category)}</Badge> : null}
                </div>
                <div className="mt-3 font-medium text-ui-ink">{stringValue(dispute.title) ?? t("disputes.untitled")}</div>
                <div className="mt-2">{stringValue(dispute.description) ?? t("disputes.noDescription")}</div>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

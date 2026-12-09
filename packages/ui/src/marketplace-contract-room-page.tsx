import "server-only";

import { revalidatePath } from "next/cache";
import { createUiServerClient } from "@masarx/api/server";
import { Badge } from "./badge";
import { Button } from "./button";
import { createUiTranslator } from "./i18n";
import { resolveLookupOptionLabel } from "./lookup-friendly-label";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import { MarketplaceActionForm, MarketplaceActionFormState } from "./marketplace-action-form";
import { normalizeArray, normalizeObject, stringValue } from "./marketplace-page-utils";
import { formatReferenceValue } from "./resource-utils";
import { formatUiError } from "./utils";
import { scrollRegionProps, scrollRowPosition } from "./scroll-region";

type MarketplaceContractRoomPageProps = {
  appBasePath: string;
  contractId: string;
  contractsHref: string;
  testIdPrefix: string;
};

const NAMESPACE = "ui.marketplace.contractRoom";
const DISPUTE_CATEGORIES = ["general", "proof", "capacity", "pricing"] as const;

function renderJson(value: unknown, label: string, row?: string) {
  return (
    <pre {...scrollRegionProps(label, "overflow-x-auto rounded-xl border border-ui-border bg-ui-surface/60 p-3 text-xs text-ui-muted", row)}>
      {JSON.stringify(value ?? {}, null, 2)}
    </pre>
  );
}

export async function MarketplaceContractRoomPage({
  appBasePath,
  contractId,
  contractsHref,
  testIdPrefix,
}: MarketplaceContractRoomPageProps) {
  const ui = createUiServerClient();
  // A failed read throws to the route error boundary (retry); an ok:false reply keeps the unavailable state (#1526).
  const room = await ui.marketplaceContractRoom({ contractId });
  const roomRecord = normalizeObject(room);
  const roomError = normalizeObject(roomRecord?.error);
  const contract = normalizeObject(roomRecord?.contract);
  const request = normalizeObject(roomRecord?.request);
  const award = normalizeObject(roomRecord?.award);
  const offer = normalizeObject(roomRecord?.offer);
  const workPackages = normalizeArray(roomRecord?.work_packages);
  const disputes = normalizeArray(roomRecord?.disputes);
  const settlements = normalizeArray(roomRecord?.settlements);
  const financeEvents = normalizeArray(roomRecord?.finance_events);
  const t = createUiTranslator(NAMESPACE);
  // Strings shared with other marketplace pages are kept once under ui.marketplace.
  const tMarketplace = createUiTranslator("ui.marketplace");

  // Server actions cannot capture the render translator, so each action creates its own.
  async function openDispute(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    try {
      const result = await createUiServerClient().marketplaceOpenDispute({
        contractId,
        workPackageId: String(formData.get("work_package_id") ?? "").trim() || null,
        title: String(formData.get("title") ?? "").trim() || null,
        description: String(formData.get("description") ?? "").trim() || null,
        category: String(formData.get("category") ?? "").trim() || "general",
        metadata: { source: "portal.marketplace.contract_room.dispute" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("disputes.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("disputes.failed")) };
    }
    return { status: "success", message: t("disputes.opened") };
  }

  async function finalizeSettlement(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    try {
      const result = await createUiServerClient().marketplaceSettlementFinalize({
        contractId,
        workPackageId: String(formData.get("work_package_id") ?? "").trim() || null,
        metadata: { source: "portal.marketplace.contract_room.finalize" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("finalize.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("finalize.failed")) };
    }
    revalidatePath(contractsHref);
    return { status: "success", message: t("finalize.done") };
  }

  async function reverseSettlement(
    _prevState: MarketplaceActionFormState,
    formData: FormData,
  ): Promise<MarketplaceActionFormState> {
    "use server";
    const t = createUiTranslator(NAMESPACE);
    try {
      const result = await createUiServerClient().marketplaceSettlementReverse({
        workPackageId: String(formData.get("work_package_id") ?? "").trim(),
        reason: String(formData.get("reason") ?? "").trim() || null,
        metadata: { source: "portal.marketplace.contract_room.reverse" },
      });
      if (result.ok === false) {
        const error = normalizeObject(result.error);
        return {
          status: "error",
          message: formatUiError(error, t("reverse.failed")),
        };
      }
    } catch (error) {
      return { status: "error", message: formatUiError(error, t("reverse.failed")) };
    }
    return { status: "success", message: t("reverse.done") };
  }

  if (!roomRecord || roomRecord.ok === false || !contract) {
    return (
      <div className="space-y-6" data-testid={`${testIdPrefix}-unavailable`}>
        <PageHeader
          title={t("unavailable.title")}
          description={t("unavailable.description")}
        />
        <Section title={t("unavailable.section")} collapsible={false}>
          <div className="rounded-2xl border border-ui-border bg-ui-surface/80 p-4 text-sm text-ui-muted">
            {formatUiError(roomError, t("unavailable.fallback"))}
          </div>
          <Button asChild variant="soft" size="sm" className="mt-4">
            <a href={contractsHref} data-testid={`${testIdPrefix}-unavailable-back`}>{t("unavailable.back")}</a>
          </Button>
        </Section>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
      <PageHeader
        title={stringValue(request?.title) ?? contractId}
        description={t("description")}
      />

      <Section title={t("sections.summary")} collapsible={false}>
        <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
          <Badge>{stringValue(contract.status) ?? t("statusFallback")}</Badge>
          {stringValue(contract.ownership_mode_key) ? <Badge>{stringValue(contract.ownership_mode_key)}</Badge> : null}
          {stringValue(contract.settlement_mode_key) ? <Badge>{stringValue(contract.settlement_mode_key)}</Badge> : null}
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="text-sm text-ui-muted">{stringValue(award?.award_reason) ?? tMarketplace("providerWorkboard.awards.noReason")}</div>
            {renderJson(offer?.pricing, tMarketplace("requestWorkspace.counter.pricingLabel"))}
          </div>
          <div className="space-y-3">{renderJson(contract.terms, tMarketplace("requestWorkspace.counter.termsLabel"))}</div>
        </div>
      </Section>

      <Section title={t("sections.workPackages")} collapsible={false}>
        {workPackages.length === 0 ? (
          <div className="text-sm text-ui-muted">{t("workPackages.empty")}</div>
        ) : (
          <div className="grid gap-4">
            {workPackages.map((workPackage, index) => {
              const workPackageId = stringValue(workPackage.id) ?? "";
              return (
                <div key={workPackageId} className="grid gap-4 rounded-2xl border border-ui-border bg-ui-surface/60 p-4 lg:grid-cols-[1fr,0.8fr,0.8fr]">
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                      <Badge>{resolveLookupOptionLabel(workPackage.status, workPackage.status_label) || t("workPackages.statusFallback")}</Badge>
                      {stringValue(workPackage.materializer_key) ? <Badge>{resolveLookupOptionLabel(workPackage.materializer_key, workPackage.materializer_label)}</Badge> : null}
                    </div>
                    {renderJson(workPackage.summary, tMarketplace("requestWorkspace.workPackages.label"), scrollRowPosition(index + 1, workPackages.length))}
                  </div>
                  <MarketplaceActionForm
                    action={finalizeSettlement}
                    submitLabel={t("finalize.submit")}
                    testIdPrefix={`${testIdPrefix}-finalize-${workPackageId}`}
                    fields={[{ name: "work_package_id", kind: "hidden", defaultValue: workPackageId }]}
                  />
                  <MarketplaceActionForm
                    action={reverseSettlement}
                    submitLabel={t("reverse.submit")}
                    testIdPrefix={`${testIdPrefix}-reverse-${workPackageId}`}
                    fields={[
                      { name: "work_package_id", kind: "hidden", defaultValue: workPackageId },
                      { name: "reason", label: t("reverse.reasonLabel"), kind: "textarea", rows: 3, placeholder: t("reverse.reasonPlaceholder") },
                    ]}
                  />
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title={t("sections.disputes")} collapsible={false}>
        <div className="grid gap-4 lg:grid-cols-[1fr,0.9fr]">
          <div className="grid gap-3">
            {disputes.length === 0 ? (
              <div className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                {t("disputes.empty")}
              </div>
            ) : (
              disputes.map((dispute) => (
                <div key={stringValue(dispute.id) ?? "dispute"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                  <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                    <Badge>{stringValue(dispute.status) ?? tMarketplace("requestWorkspace.disputes.statusFallback")}</Badge>
                    {stringValue(dispute.category) ? <Badge>{stringValue(dispute.category)}</Badge> : null}
                  </div>
                  <div className="mt-3 font-medium text-ui-ink">{stringValue(dispute.title) ?? tMarketplace("requestWorkspace.disputes.untitled")}</div>
                  <div className="mt-2">{stringValue(dispute.description) ?? tMarketplace("requestWorkspace.disputes.noDescription")}</div>
                </div>
              ))
            )}
          </div>
          <MarketplaceActionForm
            action={openDispute}
            submitLabel={t("disputes.submit")}
            testIdPrefix={`${testIdPrefix}-dispute`}
            fields={[
              { name: "work_package_id", kind: "hidden", defaultValue: stringValue(workPackages[0]?.id) ?? "" },
              { name: "title", label: t("disputes.titleLabel"), placeholder: t("disputes.titlePlaceholder") },
              {
                name: "category",
                label: t("disputes.categoryLabel"),
                kind: "select",
                defaultValue: "general",
                options: DISPUTE_CATEGORIES.map((value) => ({ label: t(`disputes.categories.${value}`), value })),
              },
              { name: "description", label: t("disputes.descriptionLabel"), kind: "textarea", rows: 5, placeholder: t("disputes.descriptionPlaceholder") },
            ]}
          />
        </div>
      </Section>

      <Section title={t("sections.ledger")} collapsible={false}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("ledger.batches")}</div>
            {settlements.length === 0 ? (
              <div className="text-sm text-ui-muted">{t("ledger.noBatches")}</div>
            ) : (
              settlements.map((settlement) => (
                <div key={stringValue(settlement.id) ?? "settlement"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted">
                  <div className="flex flex-wrap gap-2 text-xs text-ui-muted">
                    <Badge>{stringValue(settlement.status) ?? t("ledger.batchStatusFallback")}</Badge>
                    {stringValue(settlement.kind) ? <Badge>{stringValue(settlement.kind)}</Badge> : null}
                  </div>
                  <div className="mt-3">
                    {stringValue(settlement.organization_name) ??
                      (stringValue(settlement.organization_id)
                        ? formatReferenceValue(stringValue(settlement.organization_id)!)
                        : "")}
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="space-y-3">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("ledger.financeEvents")}</div>
            {financeEvents.length === 0 ? (
              <div className="text-sm text-ui-muted">{t("ledger.noFinanceEvents")}</div>
            ) : (
              financeEvents.map((event, index) => (
                <div key={stringValue(event.id) ?? "finance"} className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4">
                  {renderJson(event, t("ledger.financeEvents"), scrollRowPosition(index + 1, financeEvents.length))}
                </div>
              ))
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}

"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { createUiClient } from "@masarx/api";
import { Button } from "./button";
import { createUiTranslator } from "./i18n";
import { hasCapability, resolveCapabilitySet } from "./capabilities";
import { Input } from "./input";
import { Select } from "./select";
import { useToast } from "./use-toast";
import { formatUiError } from "./utils";

export type ServiceCatalogLevel = {
  id: string;
  key: string;
  name: string;
  description?: string | null;
  isActive: boolean;
};

export type ServiceCatalogOffering = {
  id: string;
  displayName: string;
  serviceLevelName: string;
  branchName: string;
  zoneName?: string | null;
  isAvailable: boolean;
};

export type ServiceCatalogLocation = {
  id: string;
  name: string;
};

export type ServiceCatalogZone = ServiceCatalogLocation & {
  branchId: string;
};

type ServiceCatalogFormProps = {
  organizationId?: string | null;
  capabilities?: string[] | null;
  capabilityWrite?: string | null;
  levels: ServiceCatalogLevel[];
  offerings: ServiceCatalogOffering[];
  branches: ServiceCatalogLocation[];
  zones: ServiceCatalogZone[];
};

function keyFromName(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function ServiceCatalogForm({
  organizationId,
  capabilities,
  capabilityWrite,
  levels,
  offerings,
  branches,
  zones,
}: ServiceCatalogFormProps) {
  const router = useRouter();
  const { toast } = useToast();
  const t = React.useMemo(() => createUiTranslator("ui.serviceCatalog"), []);
  const capabilitySet = React.useMemo(
    () => resolveCapabilitySet(capabilities ?? []),
    [capabilities]
  );
  const canWrite = Boolean(
    capabilityWrite?.trim() && hasCapability(capabilitySet, capabilityWrite.trim())
  );

  const [branchId, setBranchId] = React.useState("");
  const [pending, setPending] = React.useState<"level" | "offering" | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const branchSelectRef = React.useRef<HTMLSelectElement>(null);
  const zoneSelectRef = React.useRef<HTMLSelectElement>(null);

  const branchZones = zones.filter((zone) => zone.branchId === branchId);

  const syncPreHydratedBranch = () => {
    const domBranchId = branchSelectRef.current?.value ?? "";
    if (domBranchId && domBranchId !== branchId) {
      setBranchId(domBranchId);
    }
  };

  const createLevel = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    const form = event.currentTarget;
    const formData = new FormData(form);
    const levelName = String(formData.get("level_name") ?? "").trim();
    const levelKey = String(formData.get("level_key") ?? "").trim();
    const levelDescription = String(formData.get("level_description") ?? "").trim();
    const resolvedKey = levelKey || keyFromName(levelName);
    if (!organizationId || !levelName || !resolvedKey) {
      setErrorMessage(t("errors.levelRequired"));
      return;
    }
    if (!canWrite) {
      setErrorMessage(t("errors.permissionDenied"));
      return;
    }

    setPending("level");
    try {
      await createUiClient().createServiceLevel({
        organizationId,
        key: resolvedKey,
        name: levelName,
        description: levelDescription || null,
      });
      form.reset();
      toast({ tone: "success", title: t("toast.levelCreated") });
      router.refresh();
    } catch (error) {
      const message = formatUiError(error, t("errors.levelCreateFailed"));
      setErrorMessage(message);
      toast({ tone: "error", title: t("toast.levelCreateFailed"), description: message });
    } finally {
      setPending(null);
    }
  };

  const createOffering = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    const form = event.currentTarget;
    const formData = new FormData(form);
    const offeringLevelId = String(formData.get("offering_level_id") ?? "").trim();
    const submittedBranchId = String(formData.get("branch_id") ?? "").trim();
    const submittedZoneId = String(formData.get("zone_id") ?? "").trim();
    const displayName = String(formData.get("display_name") ?? "").trim();
    const rawPriority = String(formData.get("priority") ?? "").trim();
    const resolvedPriority = Number(rawPriority);
    if (!organizationId || !offeringLevelId || !submittedBranchId || !displayName) {
      setErrorMessage(t("errors.offeringRequired"));
      return;
    }
    if (!Number.isInteger(resolvedPriority) || resolvedPriority < 0) {
      setErrorMessage(t("errors.priorityInvalid"));
      return;
    }
    if (!canWrite) {
      setErrorMessage(t("errors.permissionDenied"));
      return;
    }

    setPending("offering");
    try {
      await createUiClient().createServiceOffering({
        organizationId,
        serviceLevelId: offeringLevelId,
        branchId: submittedBranchId,
        zoneId: submittedZoneId || null,
        priority: resolvedPriority,
        metadata: { display: { name: displayName } },
      });
      form.reset();
      setBranchId("");
      toast({ tone: "success", title: t("toast.offeringCreated") });
      router.refresh();
    } catch (error) {
      const message = formatUiError(error, t("errors.offeringCreateFailed"));
      setErrorMessage(message);
      toast({ tone: "error", title: t("toast.offeringCreateFailed"), description: message });
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="service-catalog-form">
      {!canWrite ? (
        <div className="rounded-2xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
          {t("form.readOnly")}
        </div>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-2">
        <form className="space-y-4 rounded-2xl border border-ui-border p-4" onSubmit={createLevel}>
          <h3 className="text-base font-semibold text-ui-ink">{t("form.addLevel")}</h3>
          <Input
            name="level_name"
            defaultValue=""
            placeholder={t("form.levelName")}
            disabled={pending !== null}
            data-testid="service-catalog-level-name"
          />
          <Input
            name="level_key"
            defaultValue=""
            placeholder={t("form.levelKey")}
            disabled={pending !== null}
            data-testid="service-catalog-level-key"
          />
          <Input
            name="level_description"
            defaultValue=""
            placeholder={t("form.levelDescription")}
            disabled={pending !== null}
            data-testid="service-catalog-level-description"
          />
          <Button type="submit" disabled={pending !== null || !canWrite} data-testid="service-catalog-level-submit">
            {pending === "level" ? t("form.creating") : t("form.createLevel")}
          </Button>
        </form>

        <form
          className="space-y-4 rounded-2xl border border-ui-border p-4"
          onFocusCapture={syncPreHydratedBranch}
          onSubmit={createOffering}
        >
          <h3 className="text-base font-semibold text-ui-ink">{t("form.addOffering")}</h3>
          <Select
            name="offering_level_id"
            defaultValue=""
            disabled={pending !== null}
            data-testid="service-catalog-offering-level"
          >
            <option value="">{t("form.selectLevel")}</option>
            {levels.filter((level) => level.isActive).map((level) => (
              <option key={level.id} value={level.id}>{level.name} ({level.key})</option>
            ))}
          </Select>
          <Select
            ref={branchSelectRef}
            name="branch_id"
            defaultValue=""
            onChange={(event) => {
              const nextBranchId = event.target.value;
              setBranchId(nextBranchId);
              const currentZoneId = zoneSelectRef.current?.value ?? "";
              if (
                zoneSelectRef.current &&
                currentZoneId &&
                !zones.some((zone) => zone.id === currentZoneId && zone.branchId === nextBranchId)
              ) {
                zoneSelectRef.current.value = "";
              }
            }}
            disabled={pending !== null}
            data-testid="service-catalog-offering-branch"
          >
            <option value="">{t("form.selectBranch")}</option>
            {branches.map((branch) => (
              <option key={branch.id} value={branch.id}>{branch.name}</option>
            ))}
          </Select>
          <Select
            ref={zoneSelectRef}
            name="zone_id"
            defaultValue=""
            disabled={pending !== null || !branchId}
            data-testid="service-catalog-offering-zone"
          >
            <option value="">{t("form.allZones")}</option>
            {branchZones.map((zone) => (
              <option key={zone.id} value={zone.id}>{zone.name}</option>
            ))}
          </Select>
          <Input
            name="display_name"
            defaultValue=""
            placeholder={t("form.displayName")}
            disabled={pending !== null}
            data-testid="service-catalog-offering-name"
          />
          <Input
            name="priority"
            type="number"
            min="0"
            step="1"
            defaultValue="0"
            placeholder={t("form.priority")}
            disabled={pending !== null}
            data-testid="service-catalog-offering-priority"
          />
          <Button type="submit" disabled={pending !== null || !canWrite} data-testid="service-catalog-offering-submit">
            {pending === "offering" ? t("form.creating") : t("form.createOffering")}
          </Button>
        </form>
      </div>

      {errorMessage ? (
        <div className="rounded-2xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted" data-testid="service-catalog-error">
          {errorMessage}
        </div>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-2">
        <div className="space-y-2">
          <h3 className="text-base font-semibold text-ui-ink">{t("list.levelsTitle")}</h3>
          {levels.map((level) => (
            <div key={level.id} className="rounded-xl border border-ui-border p-3 text-sm">
              <div className="font-medium text-ui-ink">{level.name}</div>
              <div className="text-ui-muted">{level.key}{level.description ? ` - ${level.description}` : ""}</div>
            </div>
          ))}
          {!levels.length ? <div className="text-sm text-ui-muted">{t("list.levelsEmpty")}</div> : null}
        </div>
        <div className="space-y-2">
          <h3 className="text-base font-semibold text-ui-ink">{t("list.offeringsTitle")}</h3>
          {offerings.map((offering) => (
            <div key={offering.id} className="rounded-xl border border-ui-border p-3 text-sm">
              <div className="font-medium text-ui-ink">{offering.displayName}</div>
              <div className="text-ui-muted">
                {offering.serviceLevelName} - {offering.branchName}
                {offering.zoneName ? ` - ${offering.zoneName}` : ""}
                {offering.isAvailable ? "" : ` - ${t("list.unavailable")}`}
              </div>
            </div>
          ))}
          {!offerings.length ? <div className="text-sm text-ui-muted">{t("list.offeringsEmpty")}</div> : null}
        </div>
      </div>
    </div>
  );
}

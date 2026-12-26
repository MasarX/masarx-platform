import { createUiServerClient } from "@masarx/api/server";
import { normalizeUiScopeType } from "@masarx/api";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import {
  formatUiError,
  getCapabilityDenial,
} from "../../../../../packages/ui/src/utils";
import { portalPage } from "../../_kit/portal-page";
import { isUuid } from "../_parts/request";
import {
  SettingsRequest,
  type CurrentSetting,
  type SettingCategory,
} from "../_parts/settings-request";
import { withContactRows } from "../_parts/settings-model";
import { SettingsUnavailable } from "../_parts/settings-unavailable";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const PAGE = 200;
const START_WITH = "delivery_routing_policy";
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim() ?? "";

function readScopes(value: unknown): string[] {
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(
      list
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => normalizeUiScopeType(entry))
        .filter((entry): entry is string => Boolean(entry)),
    ),
  ];
}

async function loadCategories(ui: ReturnType<typeof createUiServerClient>) {
  const found = new Map<string, SettingCategory & { needs: string }>();
  for (let offset = 0; ;) {
    const list = await ui.listResource(
      "settings_category_registry",
      {},
      PAGE,
      offset,
    );
    const items = Array.isArray(list?.items) ? list.items : [];
    for (const item of items) {
      const key = typeof item.category === "string" ? item.category.trim() : "";
      const label = [
        item.label,
        item.display_label,
        item.display_name,
        item.name,
      ].find(
        (entry): entry is string =>
          typeof entry === "string" && Boolean(entry.trim()),
      );
      const needs =
        typeof item.request_capability === "string"
          ? item.request_capability.trim()
          : "";
      // Without a permission of its own, a setting may only be changed by someone who may change the whole system.
      if (key)
        found.set(key, {
          key,
          label: label?.trim() ?? null,
          scopes: readScopes(item.allowed_scopes),
          needs: needs || "system.write",
        });
    }
    offset += items.length;
    if (
      items.length < PAGE ||
      (typeof list?.total === "number" && offset >= list.total)
    )
      break;
  }
  return [...found.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export default portalPage<PageProps>(async ({ me }, { searchParams }) => {
  if (!me)
    return <SettingsUnavailable testId="portal-settings-request-error" />;
  const ui = createUiServerClient();
  let all: Awaited<ReturnType<typeof loadCategories>>;
  try {
    all = await loadCategories(ui);
  } catch (error) {
    const denied = Boolean(getCapabilityDenial(error));
    return (
      <SettingsUnavailable
        denied={denied}
        detail={formatUiError(error, "").trim() || null}
        testId={
          denied
            ? "portal-settings-request-blocked"
            : "portal-settings-request-error"
        }
      />
    );
  }
  if (all.length === 0)
    return <SettingsUnavailable testId="portal-settings-request-error" />;

  const capabilities = resolveCapabilitySet(me.capabilities ?? []);
  const allowed = all.filter((entry) =>
    hasCapability(capabilities, entry.needs),
  );
  const asked = all.find((entry) => entry.key === first(searchParams.category));
  if (allowed.length === 0 || (asked && !allowed.includes(asked))) {
    return (
      <SettingsUnavailable
        denied
        back={allowed.length > 0}
        testId="portal-settings-request-blocked"
      />
    );
  }
  const category =
    asked ?? allowed.find((entry) => entry.key === START_WITH) ?? allowed[0]!;

  // Start where this person works, unless the address says otherwise.
  const ownType =
    normalizeUiScopeType(me.access_scope?.scope_type ?? null) ?? "tenant";
  const askedType = normalizeUiScopeType(first(searchParams.scope_type)) ?? "";
  const scopeType =
    [askedType, ownType, category.scopes[0] ?? ""].find((type) =>
      category.scopes.includes(type),
    ) ?? "";
  const ownId =
    me.access_scope?.scope_id ??
    (ownType === "tenant" ? me.org?.id : null) ??
    "";
  const scopeId =
    scopeType === "global"
      ? ""
      : first(searchParams.scope_id) ||
        (scopeType === ownType
          ? ownId
          : scopeType === "tenant"
            ? (me.org?.id ?? "")
            : "");

  const current: CurrentSetting = {
    state: "ready",
    value: null,
    configured: null,
    detail: null,
    from: null,
    versionId: null,
    resolutionId: null,
  };
  if (category.scopes.length === 0) current.state = "noScopes";
  else if (scopeType !== "global" && scopeType !== "tenant" && !scopeId)
    current.state = "choose";
  else {
    try {
      if (category.key === "label_provider") {
        // The address and key stay on the server; the browser only learns whether they are set.
        if (scopeType !== "tenant" || !isUuid(scopeId))
          current.state = "tenantOnly";
        else
          current.configured = (
            await ui.labelRendererReadiness(scopeId)
          ).configured;
      } else {
        const preview = await ui.settingsPreview({
          category: category.key,
          scopeType,
          scopeId: scopeId || null,
        });
        current.value = withContactRows(category.key, preview.value ?? null);
        current.from = preview.scope_type ?? null;
        current.versionId = preview.settings_version_id ?? null;
        current.resolutionId = preview.settings_resolution_id ?? null;
        if (preview.value === null || preview.value === undefined)
          current.state = "failed";
      }
    } catch (error) {
      current.state = getCapabilityDenial(error) ? "denied" : "failed";
      current.detail =
        category.key === "label_provider"
          ? null
          : formatUiError(error, "").trim() || null;
    }
  }
  return (
    <SettingsRequest
      key={`${category.key}|${scopeType}|${scopeId}|${current.versionId ?? ""}`}
      categories={allowed.map(({ key, label, scopes }) => ({
        key,
        label,
        scopes,
      }))}
      category={category.key}
      scopeType={scopeType}
      scopeId={scopeId}
      organizationId={me.org?.id ?? ""}
      current={current}
    />
  );
});

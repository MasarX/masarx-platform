/**
 * Shared resolution helpers for view-specific `ui_pagination` page sizes.
 *
 * Values are resolved from the `ui_pagination` settings category via the
 * server settings override ladder rather than hardcoded compile-time constants.
 */

import { normalizeUiScope } from "@masarx/api";
import { resolvePaginationSettings } from "./pagination-utils";

export type UiPaginationLimits = {
  /** Resolved page size for list / table views. */
  listPageSize: number;
  /** Resolved page size for detail / sub-resource views. */
  detailPageSize: number;
  /** Resolved fetch limit for geo / map pin queries. */
  mapPinFetchLimit: number;
  /** Resolved page size for autocomplete / typeahead lookups. */
  autocompletePageSize: number;
};

export type UiPaginationScope = {
  scopeType?: string | null;
  scopeId?: string | null;
};

export type UiPaginationPreviewClient = {
  settingsPreview?: (params: {
    category: string;
    scopeType?: string | null;
    scopeId?: string | null;
  }) => Promise<{ value?: unknown } | null | undefined>;
};

/**
 * Resolve view-specific pagination limits from a `ui_pagination` settings payload.
 * Delegates parsing and defensive bounds to {@link resolvePaginationSettings}.
 */
export function resolveUiPaginationLimits(value: unknown): UiPaginationLimits {
  const settings = resolvePaginationSettings(value);
  return {
    listPageSize: settings.listPageSize,
    detailPageSize: settings.detailPageSize,
    mapPinFetchLimit: settings.mapPinFetchLimit,
    autocompletePageSize: settings.autocompletePageSize,
  };
}

/**
 * Load `ui_pagination` limits through the server settings override ladder.
 * Defaults to tenant scope when no explicit scope is provided so tenant
 * overrides resolve ahead of the global platform default.
 */
export async function loadUiPaginationLimits(
  ui: UiPaginationPreviewClient | null | undefined,
  scope?: UiPaginationScope,
): Promise<UiPaginationLimits> {
  if (!ui || typeof ui.settingsPreview !== "function") {
    return resolveUiPaginationLimits(null);
  }
  const normalized = normalizeUiScope({
    scopeType: scope?.scopeType ?? null,
    scopeId: scope?.scopeId ?? null,
  });
  const scopeType = normalized.scopeType ?? "tenant";
  const scopeId = scopeType === "global" ? null : normalized.scopeId;
  try {
    const preview = await ui.settingsPreview({
      category: "ui_pagination",
      scopeType,
      scopeId,
    });
    return resolveUiPaginationLimits(preview?.value);
  } catch {
    return resolveUiPaginationLimits(null);
  }
}

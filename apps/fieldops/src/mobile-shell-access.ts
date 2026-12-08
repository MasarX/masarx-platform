import { getFieldOpsStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";

type MobileNavItemLike = {
  label?: unknown;
  disabled_reason?: unknown;
  items?: MobileNavItemLike[] | null;
};

type MobileNavSectionLike = {
  items?: MobileNavItemLike[] | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function normalizeLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function flattenEnabledLabels(items: MobileNavItemLike[] | null | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.disabled_reason == null) {
      const label = normalizeLabel(item.label);
      if (label) out.push(label);
    }
    if (Array.isArray(item.items)) out.push(...flattenEnabledLabels(item.items));
  }
  return out;
}

export function resolveModuleLabelsFromSections(
  sections: MobileNavSectionLike[] | null | undefined
): string[] {
  if (!Array.isArray(sections)) return [];
  const labels = sections.flatMap((section) => flattenEnabledLabels(section?.items));
  return Array.from(new Set(labels));
}

export function hasMobileSettlementAccess(capabilities: unknown): boolean {
  if (!Array.isArray(capabilities)) return false;
  const normalized = new Set(
    capabilities
      .map((value) => (typeof value === "string" ? value.trim().toLowerCase() : ""))
      .filter(Boolean)
  );

  return (
    normalized.has("tasks.read") ||
    normalized.has("finance.read") ||
    normalized.has("settlements.read")
  );
}

export function resolveAccessScopeSummary(input: {
  scopeType: unknown;
  scopeId: unknown;
}): string {
  const scopeType = normalizeLabel(input.scopeType);
  const scopeId = normalizeLabel(input.scopeId);
  if (scopeType && scopeId) return `${scopeType}:${scopeId}`;
  if (scopeType) return scopeType;
  return "unknown";
}

export function formatAccessScopeLabel(
  input: { scopeType: unknown; scopeId: unknown; scopeName?: unknown },
  labels: FieldOpsStrings["accessScope"]
): string {
  const scopeType = normalizeLabel(input.scopeType);
  if (!scopeType) return labels.unknown;

  const scopeKey = scopeType.toLowerCase() as keyof typeof labels;
  const typeLabel = Object.prototype.hasOwnProperty.call(labels, scopeKey)
    ? labels[scopeKey]
    : scopeKey.charAt(0).toUpperCase() + scopeKey.slice(1);
  const scopeName = normalizeLabel(input.scopeName);
  if (scopeName) return typeLabel + ": " + scopeName;

  const scopeId = normalizeLabel(input.scopeId);
  if (!scopeId) return typeLabel;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scopeId);
  return typeLabel + ": " + (isUuid ? scopeId.slice(0, 8) : scopeId);
}

/**
 * Driver-facing copy for a nav item the server disabled. Server reason codes,
 * capability keys and free-text details are never shown (DESIGN.md: no raw
 * ids or keys on screen); each case maps to localized catalog copy.
 */
export function formatMobileNavDisabledReason(
  reason: unknown,
  locale?: string
): {
  title: string;
  message: string;
  badge: string;
} {
  const strings = getFieldOpsStrings(resolveLocaleCode(locale));
  const copy = strings.navAccess;
  const unavailable = strings.shell.unavailable;

  if (reason == null) {
    return {
      title: unavailable,
      message: copy.unavailableMessage,
      badge: unavailable,
    };
  }

  if (typeof reason === "string") {
    const normalized = reason.trim().toLowerCase();
    if (normalized.includes("missing_capability")) {
      return {
        title: copy.noAccess,
        message: copy.noAccessMessage,
        badge: copy.noAccess,
      };
    }
    return {
      title: unavailable,
      message: copy.unavailableMessage,
      badge: unavailable,
    };
  }

  const input = asRecord(reason);
  const kindRaw = normalizeLabel(input.kind) ?? normalizeLabel(input.code) ?? normalizeLabel(input.reason);
  const kind = kindRaw ? kindRaw.toLowerCase() : "";
  const capability =
    normalizeLabel(input.capability) ??
    normalizeLabel(input.capability_key) ??
    normalizeLabel(input.required_capability) ??
    null;

  if (kind.includes("missing_capability") || capability) {
    return {
      title: copy.noAccess,
      message: copy.noAccessMessage,
      badge: copy.noAccess,
    };
  }

  const details =
    normalizeLabel(input.message) ??
    normalizeLabel(input.detail) ??
    normalizeLabel(input.error) ??
    null;

  if (details) {
    return {
      title: unavailable,
      message: copy.unavailableMessage,
      badge: unavailable,
    };
  }

  return {
    title: unavailable,
    message: copy.unavailableForAccount,
    badge: unavailable,
  };
}

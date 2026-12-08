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

type NavAccessCopy = FieldOpsStrings["navAccess"];

/**
 * The closed set of denial reasons `access_eval_capability_v1` returns for a
 * nav item (supabase/migrations/202601022113_access_control_policy_core.sql),
 * each with its own message: what is blocked, that it is an access matter, and
 * whom to ask. Each reason needs different advice, so no two share a key.
 */
const ACCESS_DENIAL_MESSAGES: ReadonlyArray<readonly [string, keyof NavAccessCopy]> = [
  ["missing_capability", "deniedMissingCapability"],
  ["no_capabilities", "deniedNoCapabilities"],
  ["no_roles", "deniedNoRoles"],
  ["explicit_deny", "deniedExplicit"],
  ["no_policy", "deniedNoPolicy"],
];

/** The message key for a server reason code, or null when the code is not a known denial. */
function accessDenialMessageKey(code: string | null): keyof NavAccessCopy | null {
  if (!code) return null;
  const normalized = code.trim().toLowerCase();
  // Prefixed forms such as "missing_capability:tasks.complete" keep their reason.
  const match = ACCESS_DENIAL_MESSAGES.find(([reasonCode]) => normalized.includes(reasonCode));
  return match ? match[1] : null;
}

/**
 * Driver-facing copy for a nav item the server disabled. The string form and
 * the object form (`kind`, `code` or `reason`) resolve through the same
 * mapping, so one reason always shows one message. Server reason codes,
 * capability keys and free-text details are never shown (DESIGN.md: no raw
 * ids or keys on screen); an unknown reason gets the generic copy.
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

  let denialKey: keyof NavAccessCopy | null = null;
  if (typeof reason === "string") {
    denialKey = accessDenialMessageKey(reason);
  } else if (reason != null) {
    const input = asRecord(reason);
    const codes = [input.kind, input.code, input.reason].map(normalizeLabel);
    const capability =
      normalizeLabel(input.capability) ??
      normalizeLabel(input.capability_key) ??
      normalizeLabel(input.required_capability) ??
      null;
    denialKey =
      codes.map(accessDenialMessageKey).find((key) => key !== null) ??
      (capability ? "deniedMissingCapability" : null);
  }

  if (denialKey) {
    return {
      title: copy.noAccess,
      message: copy[denialKey],
      badge: copy.noAccess,
    };
  }

  return {
    title: unavailable,
    message: copy.unavailableMessage,
    badge: unavailable,
  };
}

import { formatRoleName, resolveRoleTemplateLabel, resolveUiMessages } from "@masarx/config";
import type { MobileLocaleMode } from "../mobile-shell-display";
import { AR_STRINGS } from "./strings-ar";
import { EN_STRINGS } from "./strings-en";

// Role names in FieldOps (#1288). Every place that shows a role calls one of the two resolvers below, and both end
// at the same translated fallback ("Team member", `ui.signedInRole.fallback`), never a raw or title-cased key.
// Display only: access stays decided on the server, and callers keep passing the role key, unchanged.

function ownEntry(record: unknown, key: string): unknown {
  return record !== null && typeof record === "object" && Object.hasOwn(record, key)
    ? (record as Record<string, unknown>)[key]
    : undefined;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function normalizeRoleKey(role: unknown): string | null {
  return typeof role === "string" && role.trim() !== "" ? role.trim().toLowerCase() : null;
}

function readSharedRoleMessages(locale: MobileLocaleMode) {
  const ui = ownEntry(resolveUiMessages(locale), "ui");
  const values = ownEntry(ownEntry(ui, "resourceDetail"), "values");
  return {
    userTypes: ownEntry(values, "user_type"),
    fallback: readText(ownEntry(ownEntry(ui, "signedInRole"), "fallback")) ?? "",
  };
}

/**
 * A `user_type` in the catalog's language, from the one source #2274 made for Console, Portal and Console V2: the
 * shared lookup-value catalog `ui.resourceDetail.values.user_type`, whose English entries equal the seeded lookup
 * rows. An unlisted or missing key reads as the translated fallback.
 */
export function resolveFieldOpsUserTypeLabel(userType: unknown, locale: MobileLocaleMode): string {
  const key = normalizeRoleKey(userType);
  const { userTypes, fallback } = readSharedRoleMessages(locale);
  return (key !== null ? readText(ownEntry(userTypes, key)) : null) ?? fallback;
}

/**
 * A FieldOps work role (`driver`, `loader`, `rider`, `supervisor`: `rbac_roles.metadata.mobile_v2_role`, read by
 * `auth_get_active_role_v1`) in the catalog's language, from FieldOps' `header.roles`. Work roles are not `user_type`
 * rows, so the user_type catalog cannot name them. An unlisted or missing key reads as the same translated fallback.
 */
export function resolveFieldOpsWorkRoleLabel(role: unknown, locale: MobileLocaleMode): string {
  return readWorkRoleLabel(role, locale) ?? readSharedRoleMessages(locale).fallback;
}

/** The role-switch confirmation in the display language, naming the work role by its catalog label, never its key. */
export function formatFieldOpsRoleSwitched(role: unknown, locale: MobileLocaleMode): string {
  const strings = locale === "ar" ? AR_STRINGS : EN_STRINGS;
  return strings.more.switchedRole.replace("{role}", () => resolveFieldOpsWorkRoleLabel(role, locale));
}

function readWorkRoleLabel(role: unknown, locale: MobileLocaleMode): string | null {
  const key = normalizeRoleKey(role);
  const roles = (locale === "ar" ? AR_STRINGS : EN_STRINGS).header.roles;
  return key !== null ? readText(ownEntry(roles, key)) : null;
}

/**
 * An eligible role from `ui_get_fieldops_active_role_v1`, which returns `role_key` (`rbac_roles.key`) and `label`
 * (`rbac_roles.name`, one English-seeded column) but no work-role field. A role-template key is named only by the
 * shared helper `formatRoleName` (packages/config/src/role-name.ts, #2311): its catalog label while the role keeps its
 * seeded name, else the tenant's stored name, isolated in Arabic. Any other key reads as a known work role's catalog
 * label, else the stored name through the same helper, else the translated fallback. Never the role key alone.
 */
export function resolveFieldOpsActiveRoleLabel(
  role: { readonly roleKey: string; readonly label: string | null },
  locale: MobileLocaleMode,
): string {
  const key = normalizeRoleKey(role.roleKey);
  const name = readText(role.label)?.trim() ?? null;
  // Only the key decides whether this is a seeded template, so a renamed template still reaches `formatRoleName`.
  const isRoleTemplate = key !== null && resolveRoleTemplateLabel({ key }, locale) !== null;
  if (!isRoleTemplate) {
    const workRole = readWorkRoleLabel(key, locale);
    if (workRole !== null) return workRole;
    if (name === null) return readSharedRoleMessages(locale).fallback;
  }
  // The callers show this as plain text (a `<Text>` child or a `{role}` substitution) and isolate nothing themselves,
  // so the isolating `formatRoleName`, not `roleDisplayName`, keeps each name isolated exactly once.
  return formatRoleName({ key, name }, locale);
}

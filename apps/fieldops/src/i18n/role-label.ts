import { resolveUiMessages } from "@masarx/config";
import type { MobileLocaleMode } from "../mobile-shell-display";
import { isolateFieldOpsValue } from "./bidi";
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
    roleTemplates: ownEntry(values, "role_template"),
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
 * (`rbac_roles.name`, one English-seeded column) but no work-role field. In order: a known work role's catalog label;
 * a seeded role template's label from the shared catalog `ui.resourceDetail.values.role_template`; the tenant's own
 * name as stored, isolated for mixed-direction text; else the translated fallback. Never the role key.
 */
export function resolveFieldOpsActiveRoleLabel(
  role: { readonly roleKey: string; readonly label: string | null },
  locale: MobileLocaleMode,
): string {
  const workRole = readWorkRoleLabel(role.roleKey, locale);
  if (workRole !== null) return workRole;
  const shared = readSharedRoleMessages(locale);
  const key = normalizeRoleKey(role.roleKey);
  const template = key !== null ? readText(ownEntry(shared.roleTemplates, key)) : null;
  if (template !== null) return template;
  const serverName = readText(role.label)?.trim() ?? null;
  return serverName !== null ? isolateFieldOpsValue(serverName, locale) : shared.fallback;
}

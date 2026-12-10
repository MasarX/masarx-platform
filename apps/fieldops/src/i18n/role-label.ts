import { resolveUiMessages } from "@masarx/config";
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
  return {
    userTypes: ownEntry(ownEntry(ownEntry(ui, "resourceDetail"), "values"), "user_type"),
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
  const key = normalizeRoleKey(role);
  const roles = (locale === "ar" ? AR_STRINGS : EN_STRINGS).header.roles;
  return (key !== null ? readText(ownEntry(roles, key)) : null) ?? readSharedRoleMessages(locale).fallback;
}

/**
 * An eligible role from `ui_get_fieldops_active_role_v1`: the server's label (`rbac_roles.name`), else the work role's
 * catalog label, else the translated fallback; never the role key.
 */
export function resolveFieldOpsActiveRoleLabel(
  role: { readonly roleKey: string; readonly label: string | null },
  locale: MobileLocaleMode,
): string {
  return readText(role.label) ?? resolveFieldOpsWorkRoleLabel(role.roleKey, locale);
}

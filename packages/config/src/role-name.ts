import { resolveUiMessages } from "./messages";

/** A role (`rbac_roles`) or role template (`rbac_role_templates`) as a screen has it: its key when known, and its stored name. */
export type RoleNameSource = {
  readonly key?: string | null;
  readonly name?: string | null;
};

function readRoleTemplateCatalog(locale: string): Record<string, unknown> {
  const ui = resolveUiMessages(locale).ui as
    { resourceDetail?: { values?: { role_template?: unknown } } } | undefined;
  const catalog = ui?.resourceDetail?.values?.role_template;
  return catalog && typeof catalog === "object" && !Array.isArray(catalog)
    ? (catalog as Record<string, unknown>)
    : {};
}

function readLabel(
  catalog: Record<string, unknown>,
  key: string,
): string | null {
  const value = Object.prototype.hasOwnProperty.call(catalog, key)
    ? catalog[key]
    : undefined;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * A seeded role template's name in the locale's language, from the shared catalog `ui.resourceDetail.values.role_template`
 * (#2298), whose English entries equal the seeded names (tests/unit/frontend/role-template-catalog-coverage.test.js).
 * A role is seeded while it still has its template's seeded English name: by its key when the screen has it, else by
 * that name (Console's invite options carry no key). Null for a tenant's own or renamed role, whose stored name the
 * caller shows as stored and isolated. Display and on-screen search only: table search and "contains" filters match
 * this label as well as the stored name and key (#2315); values sent to the server, sorting and access stay on the
 * stored key, id and name.
 */
export function resolveRoleTemplateLabel(
  role: RoleNameSource,
  locale: string,
): string | null {
  const name = role.name?.trim() ?? "";
  const english = readRoleTemplateCatalog("en");
  const key =
    role.key?.trim() ||
    Object.keys(english).find(
      (candidate) => name !== "" && readLabel(english, candidate) === name,
    );
  if (!key) return null;
  const seededName = readLabel(english, key);
  if (seededName === null || (name !== "" && name !== seededName)) return null;
  return readLabel(readRoleTemplateCatalog(locale), key) ?? seededName;
}

function storedRoleName(role: RoleNameSource): string {
  return role.name?.trim() || role.key?.trim() || "";
}

/**
 * A role's name without bidi isolation: the seeded template's catalog label, else the stored name (or, without one,
 * the key). Only for callers that isolate each field themselves, such as `joinFields`, so the name is isolated once.
 */
export function roleDisplayName(role: RoleNameSource, locale: string): string {
  return resolveRoleTemplateLabel(role, locale) ?? storedRoleName(role);
}

/**
 * A role's name as plain text (an `<option>`, a toast, a title): the seeded template's catalog label, else the stored
 * name (or, without one, the key), in Arabic wrapped in a first-strong isolate (U+2068..U+2069) so a Latin name keeps
 * its place in RTL text. Markup wraps the stored name in `<bdi>` instead.
 */
export function formatRoleName(role: RoleNameSource, locale: string): string {
  const label = resolveRoleTemplateLabel(role, locale);
  if (label !== null) return label;
  const stored = storedRoleName(role);
  return stored && locale.toLowerCase().split("-")[0] === "ar"
    ? `\u2068${stored}\u2069`
    : stored;
}

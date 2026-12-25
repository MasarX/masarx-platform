// Role names for people. The shared catalog names the seeded role templates; a role known only
// by its code, such as `client_admin`, gets its name here.
import { formatRoleName, resolveRoleTemplateLabel, type RoleNameSource } from '@masarx/config';
import { catalogLabel } from '@/lib/decision-labels';
import type { Translate } from '@/lib/i18n';

export function roleLabel(role: RoleNameSource, t: Translate, locale: string): string {
  const known =
    resolveRoleTemplateLabel(role, locale) ??
    (role.name?.trim() ? null : catalogLabel(t, 'platformAccess.roleName', role.key));
  return known ?? formatRoleName(role, locale);
}

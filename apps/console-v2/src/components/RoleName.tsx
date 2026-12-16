// RoleName.tsx — a role or role template's name in markup (#2298, #2324): a seeded template's catalog label in the
// active language, else the tenant's stored name in <bdi>, through the shared helper in packages/config/src/role-name.ts.
// Search and "contains" filters match this label as well as the stored name and key (#2315, column `searchText`);
// sorting and mutations keep the stored key, id and name. Plain text (an option, a toast, an accessible name) uses
// `formatRoleName` instead. Platform → Access still has a local copy until #2361 moves it here.
import type { ReactNode } from 'react';
import { resolveRoleTemplateLabel, roleDisplayName, type RoleNameSource } from '@masarx/config';

export function RoleName({ role, locale }: { role: RoleNameSource; locale: string }): ReactNode {
  const label = resolveRoleTemplateLabel(role, locale);
  if (label !== null) return label;
  const stored = roleDisplayName(role, locale);
  return stored ? <bdi>{stored}</bdi> : '—';
}

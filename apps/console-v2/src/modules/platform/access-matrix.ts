// What each role may do, worked out the way the server does it.
//
// Two stores answer the question. The access policy decides every action check
// (`access_eval_capability_v1`: role rules, wildcards, then deny rules). Role permissions
// (`rbac_role_permissions`) guard the stored rows. A permission that only the second one holds
// is not enough to act, so the table never shows it as allowed.
import type { RoleNameSource } from '@masarx/config';

export type AccessAnswer = 'allowed' | 'partly' | 'roleOnly' | 'notAllowed';

export interface PolicyRoleRule {
  key?: string;
  capability_keys?: string[];
}

export interface PolicyDenyRule {
  capability_key?: string | null;
  scope_type?: string | null;
  scope_id?: string | null;
}

export interface MatrixRoleRow extends RoleNameSource {
  id: string;
  key: string;
  is_active: boolean;
}

export interface MatrixRole {
  key: string;
  name: RoleNameSource;
  /** The stored role, when the organization has one for this key. */
  row: MatrixRoleRow | null;
  rules: string[];
  /** Permission -> when it was given. */
  granted: Map<string, string | null>;
}

export interface AccessDecision {
  answer: AccessAnswer;
  /** The policy rule that allows it, such as `shipments.*`. */
  rule: string | null;
  blocked: boolean;
  /** Narrower levels where a deny rule still refuses it. */
  blockedBelow: string[];
  held: boolean;
  grantedAt: string | null;
}

/** The same test as `public.capability_key_match`. */
export function capabilityRuleMatches(capability: string, rule: string | null | undefined): boolean {
  const value = rule ?? '';
  if (!value.trim()) return false;
  if (value === '*' || value === capability) return true;
  return value.endsWith('.*') && capability.startsWith(value.slice(0, -1));
}

export function buildMatrixRoles(
  rows: MatrixRoleRow[],
  permissions: Array<{ role_id: string; permission_value?: string | null; granted_at?: string | null }>,
  policyRoles: PolicyRoleRule[],
): MatrixRole[] {
  const roles = new Map<string, MatrixRole>();
  const byId = new Map<string, MatrixRole>();
  for (const row of rows) {
    if (!row.is_active) continue;
    const role: MatrixRole = { key: row.key, name: row, row, rules: [], granted: new Map() };
    roles.set(row.key, role);
    byId.set(row.id, role);
  }
  for (const permission of permissions) {
    if (!permission.permission_value) continue;
    byId.get(permission.role_id)?.granted.set(permission.permission_value, permission.granted_at ?? null);
  }
  for (const rule of policyRoles) {
    if (!rule.key) continue;
    const role = roles.get(rule.key) ?? {
      key: rule.key,
      name: { key: rule.key },
      row: null,
      rules: [],
      granted: new Map<string, string | null>(),
    };
    role.rules = [...role.rules, ...(rule.capability_keys ?? [])];
    roles.set(rule.key, role);
  }
  return [...roles.values()];
}

/** Every permission the policy lists or a role holds, without the wildcard rules. */
export function matrixPermissions(policyCapabilities: string[], roles: MatrixRole[]): string[] {
  const all = new Set(policyCapabilities);
  for (const role of roles) for (const key of role.granted.keys()) all.add(key);
  return [...all].filter((key) => !key.includes('*')).sort((a, b) => a.localeCompare(b));
}

export function permissionGroup(permission: string): string {
  return permission.split('.')[0] ?? permission;
}

// Deny rules match one level only, so a rule below the viewed level does not show in its answer.
const LEVEL_RANK: Record<string, number> = {
  global: 0,
  tenant: 1,
  client: 2,
  sender: 3,
  source: 4,
  resource: 4,
};

/** The level the server checks at: it reads `platform` as `global` and `organization` as `tenant`. */
export function serverLevel(type: string | null | undefined): string {
  const level = (type || 'global').toLowerCase();
  return level === 'platform' ? 'global' : level === 'organization' ? 'tenant' : level;
}

export function decideAccess(
  permission: string,
  role: MatrixRole,
  denies: PolicyDenyRule[],
  scope: { type: string | null | undefined; id: string | null | undefined },
): AccessDecision {
  const blocked = denies.some(
    (deny) =>
      capabilityRuleMatches(permission, deny.capability_key) &&
      (!deny.scope_type ||
        (deny.scope_type === scope.type && (!deny.scope_id || deny.scope_id === scope.id))),
  );
  const viewed = LEVEL_RANK[serverLevel(scope.type)] ?? 0;
  const blockedBelow = [
    ...new Set(
      denies.flatMap((deny) =>
        deny.scope_type &&
        (LEVEL_RANK[deny.scope_type] ?? 0) > viewed &&
        capabilityRuleMatches(permission, deny.capability_key)
          ? [deny.scope_type]
          : [],
      ),
    ),
  ];
  const rule = role.rules.find((candidate) => capabilityRuleMatches(permission, candidate)) ?? null;
  const held = [...role.granted.keys()].some((candidate) => capabilityRuleMatches(permission, candidate));
  const answer = blocked
    ? 'notAllowed'
    : rule
      ? blockedBelow.length > 0
        ? 'partly'
        : 'allowed'
      : held
        ? 'roleOnly'
        : 'notAllowed';
  return { answer, rule, blocked, blockedBelow, held, grantedAt: role.granted.get(permission) ?? null };
}

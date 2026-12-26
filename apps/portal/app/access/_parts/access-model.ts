import { normalizePolicy } from "../../../../../packages/ui/src/access-policy/normalize";
import { summarizeAccessPolicyChanges } from "../../../../../packages/ui/src/access-policy-diff";

/** Parts of the product, in menu order. Each lists the first words of the permissions that belong to it. */
const AREAS: Record<string, string[]> = {
  shipments: [
    "shipments",
    "customer_shipment_changes",
    "labels",
    "label_design",
    "recipients",
    "addresses",
    "returns",
    "hold",
    "imports",
  ],
  routes: [
    "routes",
    "route_plans",
    "trips",
    "pickups",
    "fleet",
    "zones",
    "tasks",
    "location_pings",
    "user_devices",
    "kyc",
  ],
  exceptions: ["manual_review", "support", "alerts"],
  warehouse: [
    "warehouse",
    "warehouse_transfers",
    "branches",
    "baskets",
    "handling_units",
    "scan_events",
  ],
  marketplace: ["marketplace"],
  money: [
    "cod",
    "cash_drop",
    "finance",
    "billing",
    "invoices",
    "settlements",
    "client_statements",
    "client_invoices",
    "wallet",
    "agreements",
    "disputes",
  ],
  workflows: ["workflows", "workflow_runs", "requests", "operation_handlers"],
  integrations: [
    "integrations",
    "integration_plugins",
    "automation_marketplace",
    "mappings",
    "webhooks",
    "webhook_sources",
    "api_gateway",
    "api_routes",
    "provider_auth",
    "token_rotation",
    "client_updates",
    "client_api_keys",
  ],
  settings: [
    "access_policy",
    "client_team",
    "settings",
    "users",
    "organizations",
    "clients",
    "senders",
    "service_offerings",
    "network",
    "lookups",
    "feature_flags",
    "tenant_signup_requests",
    "console_metadata",
    "audit_log",
    "observability",
    "insights",
    "system",
  ],
};

export type Area = { key: string; permissions: string[] };
export type Level = "none" | "view" | "some" | "full";
export type RoleView = {
  key: string;
  name: string;
  everything: boolean;
  permissions: Set<string>;
};

const areaOf = new Map(
  Object.entries(AREAS).flatMap(([area, things]) =>
    things.map((thing) => [thing, area] as const),
  ),
);

export function areaKey(permission: string) {
  const thing = permission.split(".")[0] ?? "";
  return (
    areaOf.get(thing) ??
    (thing.startsWith("marketplace") ? "marketplace" : "other")
  );
}

export function groupPermissions(permissions: Iterable<string>): Area[] {
  const groups = new Map<string, string[]>(
    [...Object.keys(AREAS), "other"].map((key) => [key, []]),
  );
  for (const permission of [...new Set(permissions)].sort()) {
    if (permission && permission !== "*")
      groups.get(areaKey(permission))!.push(permission);
  }
  return [...groups]
    .filter(([, list]) => list.length > 0)
    .map(([key, list]) => ({ key, permissions: list }));
}

export const isView = (permission: string) =>
  /\.(read|download)$/.test(permission);

export function levelOf(
  area: Area,
  holds: (permission: string) => boolean,
): Level {
  const held = area.permissions.filter(holds);
  if (held.length === 0) return "none";
  if (held.every(isView)) return "view";
  return held.length === area.permissions.length ? "full" : "some";
}

export function readRoles(policy: unknown): RoleView[] {
  return normalizePolicy(policy).roles.map((role) => {
    const permissions = new Set(role.capability_keys ?? []);
    return {
      key: role.key,
      name: role.label ?? role.key,
      everything: permissions.has("*"),
      permissions,
    };
  });
}

/** Every permission the policy names, whether or not a role has it. */
export function readPermissions(policy: unknown): string[] {
  const { roles, capabilities } = normalizePolicy(policy);
  return [
    ...new Set([
      ...capabilities.map((entry) => entry.key),
      ...roles.flatMap((role) => role.capability_keys ?? []),
    ]),
  ].filter((key) => key !== "*");
}

function editRole(
  policy: unknown,
  roleKey: string,
  edit: (held: Set<string>) => void,
): unknown {
  const base = policy as {
    roles?: { key?: string; capability_keys?: string[] }[];
  };
  return {
    ...base,
    roles: (base.roles ?? []).map((role) => {
      if (role.key !== roleKey || role.capability_keys?.includes("*"))
        return role;
      const held = new Set(role.capability_keys ?? []);
      edit(held);
      return { ...role, capability_keys: [...held].sort() };
    }),
  };
}

export function setLevel(
  policy: unknown,
  roleKey: string,
  area: Area,
  level: Exclude<Level, "some">,
) {
  return editRole(policy, roleKey, (held) => {
    for (const permission of area.permissions) {
      if (level === "full" || (level === "view" && isView(permission)))
        held.add(permission);
      else held.delete(permission);
    }
  });
}

export function togglePermission(
  policy: unknown,
  roleKey: string,
  permission: string,
) {
  return editRole(policy, roleKey, (held) => {
    if (!held.delete(permission)) held.add(permission);
  });
}

export function policyChanges(before: unknown, after: unknown) {
  const diff = summarizeAccessPolicyChanges(before, after);
  if (!diff) return null;
  const count =
    diff.capability.added.length +
    diff.capability.removed.length +
    diff.role.added.length +
    diff.role.removed.length +
    diff.role.updated.length +
    diff.assignments.userTypeChanged.length +
    diff.assignments.userIdChanged.length +
    diff.denies.added.length +
    diff.denies.removed.length;
  return { ...diff, count };
}

export { normalizePolicy };

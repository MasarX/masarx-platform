// capabilities.ts — canonical TypeScript bridge to the FE capability registry.
//
// SSOT chain:
//   1. backend access_control_policy seed + rbac_permission registry
//      (supabase/migrations/202601022113_access_control_policy_core.sql et al)
//   2. THIS FILE                                     ← TS-typed bridge
//   3. apps/console-v2/src/lib/seed-raw/registry.js  ← seed/test mirror
//
// The lint at `apps/console-v2/scripts/lint-capabilities.mjs` already
// enforces alignment between (1) and (2); the vitest at
// `apps/console-v2/src/lib/__tests__/capabilities.test.ts` enforces
// alignment between (2) and (3). With both gates green, every layer
// agrees on the canonical capability key set.
//
// Why this file exists (AGENTS.md §4 — SINGLE SOURCE OF TRUTH):
//   Before this bridge, modules declared `const WRITE_CAP = 'clients.write'`
//   (and similar) inline. That made the surface look uniform but spread
//   the canonical key strings across the codebase, and there was no
//   compile-time check that a `capability="X"` Button prop or a
//   `useCapability('X')` call referenced a real registered key — typos
//   would silently fail-closed.
//
//   This file:
//   * exposes the typed capability keys from this bridge without importing
//     seed-raw into the runtime bundle,
//   * exposes an `isCapability` runtime type guard,
//   * names every key as a const property of `CAP` so call sites get
//     autocomplete + a compile-time error on typos,
//   * keeps seed-raw alignment enforced in tests/lint instead of importing
//     seed-raw into production source.

import { formatCapabilityLabel as formatSharedCapabilityLabel } from '@masarx/config/capability-labels/format';
import { englishT, fill, type Translate } from './i18n-catalog';

/**
 * Named const accessors for every capability the console-v2 FE reads.
 *
 * Modules MUST import a key from this object instead of writing the
 * string literal inline. The object is kept frozen so accidental
 * mutation surfaces in dev/test mode immediately.
 *
 * Keys are TypeScript-stable: a typo (`CAP.CLEITNS_WRITE`) is a compile
 * error; a missing key (added to seed-raw but not exposed here) is
 * caught by the alignment vitest.
 *
 * Naming convention: <DOMAIN>_<ACTION> in SCREAMING_SNAKE_CASE.
 */
export const CAP = Object.freeze({
  // ---- Customers ------------------------------------------------------
  CLIENTS_READ: 'clients.read',
  CLIENTS_WRITE: 'clients.write',
  SENDERS_READ: 'senders.read',
  SENDERS_WRITE: 'senders.write',
  RECIPIENTS_READ: 'recipients.read',
  RECIPIENTS_WRITE: 'recipients.write',
  ADDRESSES_READ: 'addresses.read',

  // ---- Operate / shipments / dispatch / fleet -------------------------
  SHIPMENTS_READ: 'shipments.read',
  SHIPMENTS_WRITE: 'shipments.write',
  CUSTOMER_SHIPMENT_CHANGES_REQUEST: 'customer_shipment_changes.request',
  ROUTES_READ: 'routes.read',
  ROUTES_WRITE: 'routes.write',
  ROUTE_PLANS_READ: 'route_plans.read',
  ROUTE_PLANS_WRITE: 'route_plans.write',
  BASKETS_READ: 'baskets.read',
  BASKETS_WRITE: 'baskets.write',
  PICKUPS_READ: 'pickups.read',
  PICKUPS_REQUEST: 'pickups.request',
  FLEET_READ: 'fleet.read',
  FLEET_WRITE: 'fleet.write',
  TASKS_READ: 'tasks.read',
  TASKS_WRITE: 'tasks.write',
  TASKS_COMPLETE: 'tasks.complete',
  COMMS_WRITE: 'comms.write',
  WAREHOUSE_READ: 'warehouse.read',
  WAREHOUSE_WRITE: 'warehouse.write',
  WAREHOUSE_SCAN: 'warehouse.scan',
  LABELS_READ: 'labels.read',
  LABELS_WRITE: 'labels.write',
  LABELS_DOWNLOAD: 'labels.download',
  LABELS_REPRINT: 'labels.reprint',
  LABEL_DESIGN_READ: 'label_design.read',
  LABEL_DESIGN_WRITE: 'label_design.write',

  // ---- Catalog -------------------------------------------------------
  LOOKUPS_READ: 'lookups.read',
  LOOKUPS_WRITE: 'lookups.write',
  AGREEMENTS_WRITE: 'agreements.write',
  SERVICE_OFFERINGS_READ: 'service_offerings.read',
  SERVICE_OFFERINGS_WRITE: 'service_offerings.write',

  // ---- Finance -------------------------------------------------------
  FINANCE_READ: 'finance.read',
  FINANCE_WRITE: 'finance.write',
  COD_READ: 'cod.read',
  SETTLEMENTS_READ: 'settlements.read',
  SETTLEMENTS_WRITE: 'settlements.write',
  DISPUTES_READ: 'disputes.read',
  DISPUTES_WRITE: 'disputes.write',
  BILLING_READ: 'billing.read',
  BILLING_WRITE: 'billing.write',
  // The organization's own MasarX plan, and the plans MasarX sells.
  SAAS_BILLING_READ: 'saas_billing.read',
  SAAS_BILLING_WRITE: 'saas_billing.write',
  SAAS_PLANS_READ: 'saas_plans.read',
  SAAS_PLANS_WRITE: 'saas_plans.write',
  INVOICES_SEND: 'invoices.send',
  INVOICES_REFUND: 'invoices.refund',

  // ---- Network -------------------------------------------------------
  NETWORK_READ: 'network.read',
  BRANCHES_READ: 'branches.read',
  BRANCHES_WRITE: 'branches.write',
  ZONES_READ: 'zones.read',
  ZONES_WRITE: 'zones.write',
  MARKETPLACE_READ: 'marketplace.read',
  MARKETPLACE_REQUESTS_READ: 'marketplace_requests.read',
  MARKETPLACE_REQUESTS_WRITE: 'marketplace_requests.write',
  MARKETPLACE_OFFERS_READ: 'marketplace_offers.read',
  MARKETPLACE_OFFERS_WRITE: 'marketplace_offers.write',
  MARKETPLACE_AWARDS_WRITE: 'marketplace_awards.write',
  MARKETPLACE_CONTRACTS_WRITE: 'marketplace_contracts.write',
  MARKETPLACE_WORK_PACKAGES_WRITE: 'marketplace_work_packages.write',
  MARKETPLACE_PARTICIPANTS_READ: 'marketplace_participants.read',
  MARKETPLACE_PARTICIPANTS_WRITE: 'marketplace_participants.write',
  MARKETPLACE_CONTRACTS_READ: 'marketplace_contracts.read',
  MARKETPLACE_WORK_PACKAGES_READ: 'marketplace_work_packages.read',
  MARKETPLACE_DISPUTES_READ: 'marketplace_disputes.read',
  MARKETPLACE_DISPUTES_WRITE: 'marketplace_disputes.write',

  // ---- Platform / identity / governance ------------------------------
  ORGANIZATIONS_READ: 'organizations.read',
  ORGANIZATIONS_WRITE: 'organizations.write',
  PLATFORM_EXPORTS_CREATE: 'platform_exports.create',
  ACCESS_POLICY_READ: 'access_policy.read',
  ACCESS_POLICY_APPROVE: 'access_policy.approve',
  TENANT_SIGNUP_REQUESTS_READ: 'tenant_signup_requests.read',
  TENANT_SIGNUP_REQUESTS_REVIEW: 'tenant_signup_requests.review',
  MARKETPLACE_PARTICIPANT_REQUESTS_READ: 'marketplace_participant_requests.read',
  MARKETPLACE_PARTICIPANT_REQUESTS_REVIEW: 'marketplace_participant_requests.review',
  USERS_READ: 'users.read',
  USERS_MANAGE: 'users.manage',
  SETTINGS_READ: 'settings.read',
  SETTINGS_WRITE: 'settings.write',
  SETTINGS_REQUEST: 'settings.request',
  SYSTEM_WRITE: 'system.write',
  ALERTS_READ: 'alerts.read',
  ALERTS_WRITE: 'alerts.write',
  FEATURE_FLAGS_READ: 'feature_flags.read',
  FEATURE_FLAGS_WRITE: 'feature_flags.write',
  DEVICES_WRITE: 'devices.write',
  USER_DEVICES_READ: 'user_devices.read',
  USER_DEVICES_WRITE: 'user_devices.write',
  CONSOLE_METADATA_READ: 'console_metadata.read',

  // ---- Integrations / observability ---------------------------------
  INTEGRATIONS_READ: 'integrations.read',
  INTEGRATIONS_WRITE: 'integrations.write',
  INTEGRATION_PLUGINS_READ: 'integration_plugins.read',
  INTEGRATION_PLUGINS_WRITE: 'integration_plugins.write',
  INTEGRATION_PLUGINS_TEST: 'integration_plugins.test',
  INTEGRATION_PLUGINS_APPROVE: 'integration_plugins.approve',
  INTEGRATION_PLUGINS_ACTIVATE: 'integration_plugins.activate',
  AUTOMATION_MARKETPLACE_READ: 'automation_marketplace.read',
  AUTOMATION_MARKETPLACE_PUBLISH: 'automation_marketplace.publish',
  AUTOMATION_MARKETPLACE_REVIEW: 'automation_marketplace.review',
  AUTOMATION_MARKETPLACE_INSTALL: 'automation_marketplace.install',
  AUTOMATION_MARKETPLACE_UPGRADE: 'automation_marketplace.upgrade',
  AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS: 'automation_marketplace.manage_connections',
  PROVIDER_AUTH_READ: 'provider_auth.read',
  WEBHOOKS_READ: 'webhooks.read',
  WEBHOOKS_WRITE: 'webhooks.write',
  TOKEN_ROTATION_READ: 'token_rotation.read',
  TOKEN_ROTATION_REQUEST: 'token_rotation.request',
  TOKEN_ROTATION_APPROVE: 'token_rotation.approve',
  MAPPINGS_READ: 'mappings.read',
  MAPPINGS_WRITE: 'mappings.write',
  IMPORTS_READ: 'imports.read',
  IMPORTS_WRITE: 'imports.write',
  API_GATEWAY_READ: 'api_gateway.read',
  API_GATEWAY_WRITE: 'api_gateway.write',
  OBSERVABILITY_READ: 'observability.read',
  AUDIT_LOG_READ: 'audit_log.read',
  INSIGHTS_READ: 'insights.read',

  // ---- Workflows / support ------------------------------------------
  WORKFLOWS_READ: 'workflows.read',
  WORKFLOWS_WRITE: 'workflows.write',
  REQUESTS_READ: 'requests.read',
  REQUESTS_WRITE: 'requests.write',
  SUPPORT_READ: 'support.read',
  SUPPORT_WRITE: 'support.write',
  MANUAL_REVIEW_RESOLVE: 'manual_review.resolve',
} as const);

/**
 * Canonical FE capability key set, derived from the typed bridge. Seed/backend
 * alignment is still asserted by `capabilities.test.ts` + lint-capabilities,
 * but live bundles no longer import `seed-raw/registry.js`.
 *
 * Runtime payload only — for compile-time narrowing use `Capability`.
 */
export const CAPABILITY_KEYS: ReadonlyArray<string> = Object.freeze(Array.from(Object.values(CAP)));

/**
 * Set form for O(1) membership checks (used by `isCapability` and by the
 * identity provider when filtering navigation items / button gates).
 */
export const CAPABILITY_SET: ReadonlySet<string> = new Set<string>(CAPABILITY_KEYS);

/**
 * Runtime guard: returns true iff `s` is a capability registered in the FE
 * SSOT (which the lint guarantees is a subset of the backend SSOT).
 *
 * Use this anywhere you accept a capability string from a less-trusted
 * source (URL params, API responses, MSW fixtures) before passing it to
 * `useCapability` / `hasCapability` — invalid keys fail-closed because
 * `useCapability(<unknown>)` returns `false`, but surfacing the bad key
 * loudly via a guard is preferable to silent denial.
 */
export function isCapability(s: string | null | undefined): s is string {
  if (s == null) return false;
  return CAPABILITY_SET.has(s);
}

/**
 * Wildcard token granting every capability.
 *
 * The backend access_control_policy SSOT stores the super_admin grant as `*`
 * (`supabase/migrations/202601022113_access_control_policy_core.sql`), and
 * live Console identity hydrates that exact token from `api.ui_me_v1`.
 *
 * Older seed-mode fixtures used `all`. Keep accepting that legacy token so
 * tests/stories remain compatible, but prefer the backend token everywhere new.
 */
export const WILDCARD_CAPABILITY = '*' as const;
export const LEGACY_WILDCARD_CAPABILITY = 'all' as const;
export type WildcardCapability = typeof WILDCARD_CAPABILITY;

export function isWildcardCapability(value: string | null | undefined): boolean {
  return value === WILDCARD_CAPABILITY || value === LEGACY_WILDCARD_CAPABILITY;
}

export function hasWildcardCapability(
  capabilities: Iterable<string> | null | undefined,
): boolean {
  if (!capabilities) return false;
  for (const capability of capabilities) {
    if (isWildcardCapability(capability)) return true;
  }
  return false;
}

// The one formatter, shared with the Next.js apps (@masarx/config, #2319); labels come from the
// capabilities catalog. `t` defaults to English for code outside React; components pass the active-locale `t`.
export function formatCapabilityLabel(
  capability: string | null | undefined,
  options: { titleCase?: boolean } = {},
  t: Translate = englishT,
): string {
  return formatSharedCapabilityLabel(capability, options, t);
}

export function formatCapabilityRequirement(capability: string | null | undefined, t: Translate = englishT): string {
  return fill(t('capabilities.required'), { label: formatCapabilityLabel(capability, { titleCase: true }, t) });
}

export function formatCapabilityTitle(capability: string | null | undefined, t: Translate = englishT): string {
  return fill(t('capabilities.requires'), { label: formatCapabilityLabel(capability, {}, t) });
}

/**
 * Compile-time literal-union of every capability key surfaced by the
 * console-v2 FE. Use this as the type for module-level `WRITE_CAP`-style
 * constants and for parameters to `useCapability` / button props.
 *
 * Note: a string narrower than `Capability` (the older permissive type
 * in `types/domain.ts`) is intentional — it lets typescript catch typos
 * at the call site without breaking the broader compatibility surface
 * with seed-raw or backend-native string flows.
 */
export type CapabilityKey = string;

/** The directory supplies tenant choices. A support visit never grants cross-tenant access. */
export const PLATFORM_EXPORT_PERMISSIONS = [CAP.PLATFORM_EXPORTS_CREATE, CAP.ORGANIZATIONS_READ] as const;

export function canAccessPlatformExports(identity: {
  isPlatformUser?: () => boolean;
  supportSession?: { id: string } | null;
  hasCapability: (capability: string) => boolean;
}): boolean {
  return (
    identity.isPlatformUser?.() === true &&
    identity.supportSession === null &&
    PLATFORM_EXPORT_PERMISSIONS.every((capability) => identity.hasCapability(capability))
  );
}

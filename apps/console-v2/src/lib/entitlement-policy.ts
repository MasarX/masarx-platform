import { ENTITLEMENT_SUMMARY_RPC } from '@masarx/api/entitlements';

// PostgREST uses POST for reads too. Keep identity, navigation, the picker and operational
// readback available while the summary loads or fails. Unrecognized commands stay closed.
const reads = new Set([
  ENTITLEMENT_SUMMARY_RPC,
  'ui_me_v1',
  'ui_navigation_v1',
  'ui_command_registry_v1',
  'ui_read_registry_v1',
  'ui_list_resource_v1',
  'ui_get_resource_v1',
  'ui_resource_metrics_v1',
  'ui_dashboard_metrics_v1',
  'ui_dashboard_period_figures_v1',
  'ui_get_trace_v2',
  'resolve_console_settings_v1',
  'my_feature_flags_v1',
  'list_lookup_values_v1',
  'list_lookup_values_catalog_v1',
  'list_lookup_values_catalog_json_v1',
  'list_notifications_v1',
  'ui_platform_tenants_v1',
  'ui_platform_tenant_detail_v1',
  'ui_support_access_sessions_v1',
  'ui_tenant_support_alert_v1',
  'ui_tenant_account_v1',
  'saas_admin_overview_v1',
  'saas_admin_organization_v1',
]);

const billingChanges = new Set([
  'saas_plan_change_quote_v1',
  'saas_change_plan_v1',
  'saas_set_cancellation_v1',
  'saas_save_billing_profile_v1',
  'saas_payment_method_v1',
  'saas_report_payment_v1',
]);

export interface ConsoleAccess {
  organizationId: string;
  platformHome: boolean;
  operations: boolean;
  billingRead: boolean;
  billingWrite: boolean;
  supportExpiry?: number;
}

// The browser has one Supabase client. The mounted shell owns its current decision.
// Revoke it synchronously on an identity/picker transition, before rendering the next scope.
let current: ConsoleAccess | null = null;

export function clearConsoleAccess() {
  current = null;
}

export function bindConsoleAccess(access: ConsoleAccess) {
  current = access;
  return () => {
    if (current === access) clearConsoleAccess();
  };
}

export function allowConsoleRequest(rpc: string, body: BodyInit | null | undefined) {
  if (reads.has(rpc)) return true;
  // These have independent server checks, even if the visit expired or billing is unavailable.
  if (rpc === 'support_access_end_v1' || rpc === 'support_access_revoke_v1') return true;
  if (!current) return rpc === 'tenant_user_invite_accept_v1';
  const { organizationId, platformHome, operations, billingRead, billingWrite, supportExpiry } = current;
  if (supportExpiry !== undefined && !(supportExpiry > Date.now())) return false;
  if (rpc === 'saas_billing_overview_v1') return billingRead;
  if (billingChanges.has(rpc)) return billingRead && billingWrite;
  if (platformHome) return true;
  if (!operations) return false;
  if (rpc && typeof body === 'string' && body.includes('organization_id')) {
    try {
      const args = JSON.parse(body);
      const ids = [args.p_organization_id, args.organization_id, args.p_args?.organization_id];
      if (ids.some((id) => id != null && id !== organizationId)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

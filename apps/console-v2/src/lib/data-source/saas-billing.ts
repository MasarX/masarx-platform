// What an organization pays MasarX: plans, subscriptions, limits, invoices and payments.
// Each call is one api.saas_* function in supabase/migrations/20261225140200_saas_billing_api_v1.sql.
import { liveBackendUnavailableError, liveRpc } from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';

export type BillingInterval = 'month' | 'year';
export type Entitlements = Record<string, number | boolean | null>;

export interface PlanVersion {
  plan_version_id: string;
  plan_id: string;
  plan_key: string;
  version: number;
  name_en: string;
  name_ar: string;
  description_en: string;
  description_ar: string;
  currency: string;
  price_month: number | null;
  price_year: number | null;
  trial_days: number;
  entitlements: Entitlements;
}

export interface PlanUsage {
  key: string;
  kind: 'meter' | 'gauge' | 'feature';
  name_en: string;
  name_ar: string;
  used: number | null;
  limit: number | null;
  within_plan: boolean;
  enforced: boolean;
  agreed_limit?: boolean;
  reason: string;
}

export interface PlanSummary {
  subscription: {
    status: string;
    billing_interval: BillingInterval;
    price: number | null;
    custom_price: number | null;
    current_period_end: string;
    cancel_at_period_end: boolean;
    version: number;
    plan: PlanVersion;
    scheduled_plan: PlanVersion | null;
    scheduled_interval: BillingInterval | null;
  } | null;
  usage: PlanUsage[];
}

export interface SaasInvoice extends Record<string, unknown> {
  id: string;
  organization_id: string;
  organization_name: string;
  invoice_number: string;
  status: string;
  lines: Array<{ kind: string; plan_name_en: string; plan_name_ar: string; amount: number }>;
  currency: string;
  subtotal: number;
  tax_rate: number;
  tax_amount: number;
  total: number;
  seller: Record<string, string>;
  buyer: Record<string, string>;
  period_start: string;
  period_end: string;
  issued_at: string;
  due_at: string;
  paid_at: string | null;
  void_reason: string | null;
  overdue: boolean;
  payment: { id: string; status: string; reference: string; review_note: string | null } | null;
}

export interface BillingProfile {
  legal_name: string;
  vat_number: string | null;
  billing_email: string;
  address: string | null;
  purchase_reference: string | null;
}

export interface BillingOverview extends PlanSummary {
  organization_id: string;
  plans: PlanVersion[];
  invoices: SaasInvoice[];
  payment_methods: Array<{
    id: string;
    kind: string;
    label: string;
    card_last4: string | null;
    is_default: boolean;
  }>;
  profile: BillingProfile | null;
  bank_transfer: { bank_name?: string; account_name?: string; iban?: string };
  tax_rate: number;
  events: Array<{
    id: string;
    event_type: string;
    created_at: string;
    actor_name: string | null;
    plan_name_en: string | null;
    plan_name_ar: string | null;
  }>;
}

export interface PlanChangeQuote {
  effect: 'start' | 'start_trial' | 'switch_trial' | 'upgrade_now' | 'at_period_end';
  effective_at: string;
  currency: string;
  price: number;
  trial_days: number;
  charge_now: number;
  tax_now: number;
  total_now: number;
  subscription_version: number;
  over_limits: Array<{ key: string; name_en: string; name_ar: string; used: number; limit: number }>;
}

export interface AdminPlan extends Record<string, unknown> {
  id: string;
  plan_key: string;
  name_en: string;
  name_ar: string;
  description_en: string;
  description_ar: string;
  status: string;
  is_public: boolean;
  is_default: boolean;
  sort_order: number;
  published: PlanVersion | null;
  draft: PlanVersion | null;
  subscribers: number;
}

export interface AdminSubscription extends Record<string, unknown> {
  id: string;
  organization_name: string;
  status: string;
  plan_version_id: string | null;
  plan_name_en: string | null;
  plan_name_ar: string | null;
  billing_interval: BillingInterval | null;
  currency: string | null;
  price: number | null;
  custom_price: number | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  unpaid: number;
}

export interface BillingPolicy {
  tax_rate: number;
  payment_terms_days: number;
  grace_days: number;
  invoice_prefix: string;
  seller: { legal_name?: string; vat_number?: string; address?: string; email?: string };
  bank_transfer: { bank_name?: string; account_name?: string; iban?: string };
}

export interface UsageMetric {
  metric_key: string;
  quantity: number;
  unit: string | null;
  name_en?: string;
  name_ar?: string;
}

export interface UsageHistoryPage {
  rows: Array<UsageMetric & { id: string; occurred_at: string }>;
  has_more: boolean;
  cursor: { occurred_at: string; id: string } | null;
}

export interface UsageProjection {
  period_start: string;
  period_end: string;
  as_of: string;
  rows: Array<UsageMetric & { projected_quantity: number; events: number }>;
}

export interface BillingOperationsDashboard {
  next_renewal: string | null;
  metrics: {
    runs: number;
    succeeded: number;
    retry: number;
    dead_letter: number;
    p95_delay_seconds: number | null;
  };
  renewals: Array<{
    id: string;
    subscription_period_end: string;
    status: 'processing' | 'succeeded' | 'retry' | 'dead_letter';
    attempt_count: number;
    next_attempt_at: string | null;
    completed_at: string | null;
    last_error_code: string | null;
  }>;
  dunning: Array<{
    invoice_id: string;
    invoice_number: string;
    state: 'due' | 'retrying' | 'grace' | 'suspended';
    attempt_no: number;
    next_attempt_at: string | null;
    grace_until: string | null;
    can_replay: boolean;
  }>;
}

export interface BillingAdminOverview {
  entitlements: Array<{ key: string; kind: PlanUsage['kind']; name_en: string; name_ar: string }>;
  plans: AdminPlan[];
  subscriptions: AdminSubscription[];
  invoices: SaasInvoice[];
  billing_policy: BillingPolicy;
  enforced: boolean;
}

async function call<T>(rpc: string, args?: Record<string, unknown>): Promise<T> {
  const live = await liveRpc<T>(rpc, args);
  if (live) {
    if (live.data == null) throw new Error(`${rpc} returned nothing`);
    return live.data;
  }
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError(`RPC ${rpc}`);
  const { seedBillingCall } = await import('../seed-raw/saas-billing');
  return seedBillingCall(rpc, args ?? {}) as T;
}

type Done = Record<string, unknown>;

export const saas_billing_overview_v1 = () => call<BillingOverview>('saas_billing_overview_v1');
export const saas_plan_change_quote_v1 = (planVersionId: string, interval: BillingInterval) =>
  call<PlanChangeQuote>('saas_plan_change_quote_v1', {
    p_plan_version_id: planVersionId,
    p_interval: interval,
  });
export const saas_change_plan_v1 = (planVersionId: string, interval: BillingInterval, version: number) =>
  call<PlanChangeQuote>('saas_change_plan_v1', {
    p_plan_version_id: planVersionId,
    p_interval: interval,
    p_subscription_version: version,
  });
export const saas_set_cancellation_v1 = (cancel: boolean, reason?: string) =>
  call<Done>('saas_set_cancellation_v1', { p_cancel: cancel, p_reason: reason ?? null });
export const saas_save_billing_profile_v1 = (profile: BillingProfile) =>
  call<Done>('saas_save_billing_profile_v1', { p_profile: profile });
export const saas_payment_method_v1 = (action: 'add' | 'default' | 'remove', id?: string, label?: string) =>
  call<Done>('saas_payment_method_v1', { p_action: action, p_id: id ?? null, p_label: label ?? null });
export const saas_report_payment_v1 = (invoiceId: string, reference: string) =>
  call<Done>('saas_report_payment_v1', { p_invoice_id: invoiceId, p_reference: reference });

export const saas_admin_overview_v1 = () => call<BillingAdminOverview>('saas_admin_overview_v1');
export const saas_admin_organization_v1 = (organizationId: string) =>
  call<PlanSummary>('saas_admin_organization_v1', { p_organization_id: organizationId });
export const saas_save_plan_v1 = (plan: Record<string, unknown>) =>
  call<Done>('saas_save_plan_v1', { p_plan: plan });
export const saas_set_plan_state_v1 = (planId: string, action: 'publish' | 'archive' | 'restore') =>
  call<Done>('saas_set_plan_state_v1', { p_plan_id: planId, p_action: action });
export const saas_assign_plan_v1 = (args: {
  organization_id: string;
  plan_version_id: string;
  interval: BillingInterval;
  custom_price: number | null;
  trial_days: number;
  issue_invoice: boolean;
}) => call<Done>('saas_assign_plan_v1', { p_args: args });
export const saas_end_subscription_v1 = (organizationId: string, reason: string) =>
  call<Done>('saas_end_subscription_v1', { p_organization_id: organizationId, p_reason: reason });
export const saas_save_agreed_limits_v1 = (
  organizationId: string,
  limits: Record<string, number | null>,
  reason: string,
) =>
  call<Done>('saas_save_agreed_limits_v1', {
    p_organization_id: organizationId,
    p_limits: limits,
    p_reason: reason,
  });
export const saas_review_invoice_v1 = (
  invoiceId: string,
  action: 'confirm' | 'reject' | 'void',
  note?: string,
) =>
  call<Done>('saas_review_invoice_v1', { p_invoice_id: invoiceId, p_action: action, p_note: note ?? null });
export const saas_save_billing_settings_v1 = (policy: BillingPolicy, enforced: boolean) =>
  call<Done>('saas_save_billing_settings_v1', { p_policy: policy, p_enforced: enforced });

export const saas_usage_history_v1 = (limit = 25, cursor: UsageHistoryPage['cursor'] = null) =>
  call<UsageHistoryPage>('saas_usage_history_v1', { p_limit: limit, p_cursor: cursor, p_metric_key: null });
export const saas_usage_projection_v1 = () => call<UsageProjection>('saas_usage_projection_v1');
export const saas_billing_operations_dashboard_v1 = () =>
  call<BillingOperationsDashboard>('saas_billing_operations_dashboard_v1');
export const saas_billing_dunning_replay_v1 = (invoiceId: string, attemptNo: number) =>
  call<Done>('saas_billing_dunning_replay_v1', { p_invoice_id: invoiceId, p_attempt_no: attemptNo });

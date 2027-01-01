// Demo answers for the billing screens when the console runs without a backend. Reads only:
// a write answers "done" and changes nothing, except the quote, which the plan dialog needs.
import type {
  AdminPlan,
  BillingAdminOverview,
  BillingOverview,
  PlanChangeQuote,
  PlanUsage,
  PlanVersion,
  SaasInvoice,
} from '../data-source/saas-billing';

const plan = (
  key: string,
  names: [string, string],
  descriptions: [string, string],
  price: number | null,
  limits: Array<number | null>,
): PlanVersion => ({
  plan_version_id: `plan-version-${key}`,
  plan_id: `plan-${key}`,
  plan_key: key,
  version: 1,
  name_en: names[0],
  name_ar: names[1],
  description_en: descriptions[0],
  description_ar: descriptions[1],
  currency: 'SAR',
  price_month: price,
  price_year: price === null ? null : price * 10,
  trial_days: 0,
  entitlements: {
    'shipments.created': limits[0] ?? null,
    'users.active': limits[1] ?? null,
    'drivers.active': limits[2] ?? null,
  },
});

const starter = plan(
  'starter',
  ['Starter', 'البداية'],
  ['For one city', 'لمدينة واحدة'],
  500,
  [2000, 10, 25],
);
const growth = plan(
  'growth',
  ['Growth', 'النمو'],
  ['For several branches', 'لعدة فروع'],
  2000,
  [20000, 50, 200],
);
const enterprise = plan(
  'enterprise',
  ['Enterprise', 'المؤسسات'],
  ['For high volume', 'للأحجام الكبيرة'],
  null,
  [null, null, null],
);

const entitlements: BillingAdminOverview['entitlements'] = [
  { key: 'shipments.created', kind: 'meter', name_en: 'Shipments per month', name_ar: 'الشحنات في الشهر' },
  { key: 'users.active', kind: 'gauge', name_en: 'Team members', name_ar: 'أعضاء الفريق' },
  { key: 'drivers.active', kind: 'gauge', name_en: 'Drivers', name_ar: 'السائقون' },
];
const used = [1640, 11, 18];
const usage: PlanUsage[] = entitlements.map((item, index) => {
  const limit = starter.entitlements[item.key] as number;
  const within = used[index]! <= limit;
  return {
    ...item,
    used: used[index]!,
    limit,
    within_plan: within,
    enforced: false,
    reason: within ? 'within_limit' : 'limit_reached',
  };
});

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const invoice = (number: number, status: string, issued: number): SaasInvoice => ({
  id: `saas-invoice-${number}`,
  organization_id: 'org-demo',
  organization_name: 'Demo Logistics',
  invoice_number: `MX-${String(number).padStart(6, '0')}`,
  status,
  lines: [
    { kind: 'subscription', plan_name_en: starter.name_en, plan_name_ar: starter.name_ar, amount: 500 },
  ],
  currency: 'SAR',
  subtotal: 500,
  tax_rate: 0.15,
  tax_amount: 75,
  total: 575,
  seller: { legal_name: 'MasarX', vat_number: '300000000000003' },
  buyer: { legal_name: 'Demo Logistics', billing_email: 'billing@example.test' },
  period_start: at(issued),
  period_end: at(issued + 30),
  issued_at: at(issued),
  due_at: at(issued + 14),
  paid_at: status === 'paid' ? at(issued + 3) : null,
  void_reason: null,
  overdue: false,
  payment:
    status === 'paid'
      ? { id: 'payment-1', status: 'confirmed', reference: 'TRF-1001', review_note: null }
      : null,
});
const invoices = [invoice(2, 'open', -5), invoice(1, 'paid', -35)];

const subscription: BillingOverview['subscription'] = {
  status: 'active',
  billing_interval: 'month',
  price: 500,
  custom_price: null,
  current_period_end: at(25),
  cancel_at_period_end: false,
  version: 1,
  plan: starter,
  scheduled_plan: null,
  scheduled_interval: null,
};

const overview: BillingOverview = {
  organization_id: 'org-demo',
  subscription,
  usage,
  plans: [starter, growth, enterprise],
  invoices,
  payment_methods: [
    {
      id: 'method-1',
      kind: 'bank_transfer',
      label: 'Demo Logistics operating account',
      card_last4: null,
      is_default: true,
    },
  ],
  profile: {
    legal_name: 'Demo Logistics',
    vat_number: '300000000000003',
    billing_email: 'billing@example.test',
    address: 'Riyadh',
    purchase_reference: null,
  },
  bank_transfer: { bank_name: 'Demo Bank', account_name: 'MasarX', iban: 'SA0000000000000000000000' },
  tax_rate: 0.15,
  events: [
    {
      id: 'event-1',
      event_type: 'invoice.issued',
      created_at: at(-5),
      actor_user_id: null,
      plan_name_en: starter.name_en,
      plan_name_ar: starter.name_ar,
    },
    {
      id: 'event-2',
      event_type: 'subscription.started',
      created_at: at(-35),
      actor_user_id: 'user-demo-admin',
      plan_name_en: starter.name_en,
      plan_name_ar: starter.name_ar,
    },
  ],
};

const adminPlan = (version: PlanVersion, status: string, subscribers: number, order: number): AdminPlan => ({
  id: version.plan_id,
  plan_key: version.plan_key,
  name_en: version.name_en,
  name_ar: version.name_ar,
  description_en: version.description_en,
  description_ar: version.description_ar,
  status,
  is_public: true,
  is_default: version === starter,
  sort_order: order,
  published: status === 'active' ? version : null,
  draft: status === 'active' ? null : version,
  subscribers,
});

const admin: BillingAdminOverview = {
  entitlements,
  plans: [
    adminPlan(starter, 'active', 1, 10),
    adminPlan(growth, 'active', 0, 20),
    adminPlan(enterprise, 'draft', 0, 30),
  ],
  subscriptions: [
    {
      id: 'org-demo',
      organization_name: 'Demo Logistics',
      status: 'active',
      plan_version_id: starter.plan_version_id,
      plan_name_en: starter.name_en,
      plan_name_ar: starter.name_ar,
      billing_interval: 'month',
      currency: 'SAR',
      price: 500,
      custom_price: null,
      current_period_end: at(25),
      cancel_at_period_end: false,
      unpaid: 575,
    },
    {
      id: 'org-new',
      organization_name: 'Demo Couriers',
      status: 'none',
      plan_version_id: null,
      plan_name_en: null,
      plan_name_ar: null,
      billing_interval: null,
      currency: null,
      price: null,
      custom_price: null,
      current_period_end: null,
      cancel_at_period_end: false,
      unpaid: 0,
    },
  ],
  invoices,
  billing_policy: {
    tax_rate: 0.15,
    payment_terms_days: 14,
    grace_days: 14,
    invoice_prefix: 'MX',
    seller: { legal_name: 'MasarX', vat_number: '300000000000003' },
    bank_transfer: overview.bank_transfer,
    fx_policy: { mode: 'same_currency', rates: {} },
  },
  enforced: false,
};

function quote(args: Record<string, unknown>): PlanChangeQuote {
  const target = overview.plans.find((item) => item.plan_version_id === args.p_plan_version_id) ?? growth;
  const price = (args.p_interval === 'year' ? target.price_year : target.price_month) ?? 0;
  const now = args.p_interval === 'month' && price > 500;
  const charge = now ? Math.round((price - 500) * (25 / 30) * 100) / 100 : 0;
  const tax = Math.round(charge * 15) / 100;
  return {
    effect: now ? 'upgrade_now' : 'at_period_end',
    effective_at: now ? at(0) : at(25),
    currency: 'SAR',
    price,
    trial_days: 0,
    charge_now: charge,
    tax_now: tax,
    total_now: charge + tax,
    subscription_version: 1,
    over_limits: [],
  };
}

export function seedBillingCall(rpc: string, args: Record<string, unknown>): unknown {
  if (rpc === 'saas_billing_overview_v1') return overview;
  if (rpc === 'saas_invoices_json_v1') {
    const requestedStatus = typeof args.p_status === 'string' ? args.p_status : null;
    const requestedLimit =
      typeof args.p_limit === 'number' && Number.isInteger(args.p_limit)
        ? Math.max(1, Math.min(args.p_limit, 500))
        : 50;
    const rawCursor = typeof args.p_cursor === 'string' ? args.p_cursor : '';
    const cursorOffset = rawCursor.startsWith('seed:')
      ? Math.max(0, Number.parseInt(rawCursor.slice('seed:'.length), 10) || 0)
      : 0;
    const filtered = requestedStatus ? invoices.filter((item) => item.status === requestedStatus) : invoices;
    const rows = filtered.slice(cursorOffset, cursorOffset + requestedLimit);
    const nextOffset = cursorOffset + rows.length;
    const hasMore = nextOffset < filtered.length;
    return {
      rows,
      has_more: hasMore,
      cursor: hasMore ? `seed:${nextOffset}` : null,
    };
  }
  if (rpc === 'saas_admin_overview_v1') return admin;
  if (rpc === 'saas_admin_organization_v1') {
    return args.p_organization_id === 'org-demo' ? { subscription, usage } : { subscription: null, usage };
  }
  if (rpc === 'saas_plan_change_quote_v1' || rpc === 'saas_change_plan_v1') return quote(args);
  return { ok: true };
}

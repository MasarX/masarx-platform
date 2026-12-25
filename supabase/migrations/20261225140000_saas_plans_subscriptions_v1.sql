-- What an organization pays MasarX: plans, subscriptions, plan limits, invoices and payments.
-- `subscriptions` and `billing_invoices` stay what a tenant charges its own clients.
-- Plans and limits are rows. A published plan version never changes, and every subscription and
-- invoice names the version it used. Every write goes through the api.saas_* functions.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-------------------------------------------------------------------------------
-- 1) Lookups
-------------------------------------------------------------------------------
INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable) VALUES
  ('saas_plan_status', 'Lifecycle of a MasarX plan', 'finance', 'tier_1', FALSE),
  ('saas_entitlement_kind', 'How a plan limit is measured', 'finance', 'tier_1', FALSE),
  ('saas_billing_interval', 'How often a MasarX subscription is billed', 'finance', 'tier_1', FALSE),
  ('saas_subscription_status', 'State of an organization''s MasarX subscription', 'finance', 'tier_1', FALSE),
  ('saas_invoice_status', 'State of a MasarX invoice', 'finance', 'tier_1', FALSE),
  ('saas_payment_status', 'State of a payment for a MasarX invoice', 'finance', 'tier_1', FALSE),
  ('saas_payment_kind', 'Way of paying a MasarX invoice', 'finance', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status, metadata)
SELECT d.id, v.value, v.label, v.description, v.sort_order, v.is_default, 'active', '{}'::jsonb
FROM public.lookup_definitions d
JOIN (VALUES
  ('saas_plan_status', 'draft', 'Draft', 'Only platform staff see it', 10, TRUE),
  ('saas_plan_status', 'active', 'Active', 'Has a published version', 20, FALSE),
  ('saas_plan_status', 'archived', 'Archived', 'Closed to new subscribers', 30, FALSE),
  ('saas_entitlement_kind', 'meter', 'Monthly use', 'Counted from the first day of the month (UTC)', 10, TRUE),
  ('saas_entitlement_kind', 'gauge', 'Current count', 'Counted from the live records', 20, FALSE),
  ('saas_entitlement_kind', 'feature', 'Feature', 'Included or not', 30, FALSE),
  ('saas_billing_interval', 'month', 'Monthly', 'Billed every month', 10, TRUE),
  ('saas_billing_interval', 'year', 'Yearly', 'Billed every year', 20, FALSE),
  ('saas_subscription_status', 'trialing', 'Trial', 'Free trial', 10, FALSE),
  ('saas_subscription_status', 'active', 'Active', 'In good standing', 20, TRUE),
  ('saas_subscription_status', 'past_due', 'Payment due', 'An invoice is late and the grace period is running', 30, FALSE),
  ('saas_subscription_status', 'suspended', 'Suspended', 'The grace period ended without payment', 40, FALSE),
  ('saas_subscription_status', 'canceled', 'Canceled', 'Ended', 50, FALSE),
  ('saas_invoice_status', 'open', 'Open', 'Waiting for payment', 10, TRUE),
  ('saas_invoice_status', 'paid', 'Paid', 'Paid in full', 20, FALSE),
  ('saas_invoice_status', 'void', 'Void', 'Withdrawn', 30, FALSE),
  ('saas_payment_status', 'reported', 'Waiting for confirmation', 'Reported by the organization', 10, TRUE),
  ('saas_payment_status', 'confirmed', 'Confirmed', 'Received', 20, FALSE),
  ('saas_payment_status', 'rejected', 'Not received', 'Could not be matched', 30, FALSE),
  ('saas_payment_kind', 'bank_transfer', 'Bank transfer', 'Paid by transfer', 10, TRUE),
  ('saas_payment_kind', 'card', 'Card', 'Paid through the card provider', 20, FALSE)
) AS v(category, value, label, description, sort_order, is_default) ON v.category = d.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-------------------------------------------------------------------------------
-- 2) Tables
-------------------------------------------------------------------------------
CREATE TABLE public.saas_entitlements (
  key TEXT PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.]*$'),
  kind TEXT NOT NULL,
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  source_filter JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 100,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.saas_entitlements IS
  'What a plan can limit or include. A feature ships its key here and calls check_plan_entitlement_v1.';

CREATE TABLE public.saas_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_key TEXT NOT NULL UNIQUE CHECK (plan_key ~ '^[a-z][a-z0-9_]*$'),
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  description_en TEXT NOT NULL DEFAULT '',
  description_ar TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX saas_plans_one_default_idx ON public.saas_plans (is_default) WHERE is_default;
COMMENT ON COLUMN public.saas_plans.is_default IS 'New organizations start on this plan once it is active.';

CREATE TABLE public.saas_plan_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id UUID NOT NULL REFERENCES public.saas_plans(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  currency TEXT NOT NULL DEFAULT 'SAR' CHECK (currency ~ '^[A-Z]{3}$'),
  price_month NUMERIC(14,2) CHECK (price_month >= 0),
  price_year NUMERIC(14,2) CHECK (price_year >= 0),
  trial_days INTEGER NOT NULL DEFAULT 0 CHECK (trial_days BETWEEN 0 AND 365),
  entitlements JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(entitlements) = 'object'),
  published_at TIMESTAMPTZ,
  published_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version)
);
CREATE UNIQUE INDEX saas_plan_versions_one_draft_idx ON public.saas_plan_versions (plan_id) WHERE published_at IS NULL;
CREATE INDEX saas_plan_versions_published_by_idx ON public.saas_plan_versions (published_by);
COMMENT ON COLUMN public.saas_plan_versions.price_month IS 'Before tax. NULL means the plan is not sold online at this interval.';
COMMENT ON COLUMN public.saas_plan_versions.entitlements IS
  'Limit or feature by entitlement key. NULL or a missing limit is unlimited. A missing feature is not included.';

CREATE TABLE public.saas_subscriptions (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  plan_version_id UUID NOT NULL REFERENCES public.saas_plan_versions(id),
  status TEXT NOT NULL,
  billing_interval TEXT NOT NULL,
  custom_price NUMERIC(14,2) CHECK (custom_price >= 0),
  period_anchor TIMESTAMPTZ NOT NULL,
  current_period_start TIMESTAMPTZ NOT NULL,
  current_period_end TIMESTAMPTZ NOT NULL,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  cancel_reason TEXT,
  canceled_at TIMESTAMPTZ,
  scheduled_plan_version_id UUID REFERENCES public.saas_plan_versions(id),
  scheduled_interval TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (current_period_end > current_period_start),
  CHECK ((scheduled_plan_version_id IS NULL) = (scheduled_interval IS NULL))
);
CREATE INDEX saas_subscriptions_due_idx ON public.saas_subscriptions (current_period_end) WHERE canceled_at IS NULL;
CREATE INDEX saas_subscriptions_plan_version_idx ON public.saas_subscriptions (plan_version_id);
CREATE INDEX saas_subscriptions_scheduled_idx ON public.saas_subscriptions (scheduled_plan_version_id);

CREATE TABLE public.saas_subscription_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  plan_version_id UUID REFERENCES public.saas_plan_versions(id),
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX saas_subscription_events_org_idx ON public.saas_subscription_events (organization_id, created_at DESC);
CREATE INDEX saas_subscription_events_plan_version_idx ON public.saas_subscription_events (plan_version_id);
CREATE INDEX saas_subscription_events_actor_idx ON public.saas_subscription_events (actor_user_id);

CREATE TABLE public.saas_billing_profiles (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  legal_name TEXT NOT NULL CHECK (btrim(legal_name) <> ''),
  vat_number TEXT,
  billing_email TEXT NOT NULL CHECK (billing_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  address TEXT,
  purchase_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.saas_payment_methods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT NOT NULL CHECK (btrim(label) <> ''),
  provider TEXT,
  provider_reference TEXT,
  card_last4 TEXT CHECK (card_last4 ~ '^[0-9]{4}$'),
  card_expires_on DATE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((provider IS NULL) = (provider_reference IS NULL))
);
CREATE UNIQUE INDEX saas_payment_methods_one_default_idx ON public.saas_payment_methods (organization_id) WHERE is_default;
CREATE INDEX saas_payment_methods_org_idx ON public.saas_payment_methods (organization_id);
COMMENT ON COLUMN public.saas_payment_methods.provider_reference IS
  'Token issued by the card provider. Card numbers are never stored.';

CREATE TABLE public.saas_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  sequence_no BIGINT NOT NULL UNIQUE,
  invoice_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open',
  plan_version_id UUID NOT NULL REFERENCES public.saas_plan_versions(id),
  lines JSONB NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  currency TEXT NOT NULL,
  subtotal NUMERIC(14,2) NOT NULL CHECK (subtotal > 0),
  tax_rate NUMERIC(6,4) NOT NULL CHECK (tax_rate >= 0),
  tax_amount NUMERIC(14,2) NOT NULL,
  total NUMERIC(14,2) NOT NULL,
  seller JSONB NOT NULL,
  buyer JSONB NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  voided_at TIMESTAMPTZ,
  void_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (total = subtotal + tax_amount)
);
CREATE INDEX saas_invoices_org_idx ON public.saas_invoices (organization_id, issued_at DESC);
CREATE INDEX saas_invoices_open_idx ON public.saas_invoices (due_at) WHERE paid_at IS NULL AND voided_at IS NULL;
CREATE INDEX saas_invoices_plan_version_idx ON public.saas_invoices (plan_version_id);

CREATE TABLE public.saas_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  reference TEXT NOT NULL CHECK (btrim(reference) <> ''),
  reported_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX saas_payments_one_waiting_idx ON public.saas_payments (invoice_id) WHERE reviewed_at IS NULL;
CREATE INDEX saas_payments_invoice_idx ON public.saas_payments (invoice_id);
CREATE INDEX saas_payments_org_idx ON public.saas_payments (organization_id);
CREATE INDEX saas_payments_reported_by_idx ON public.saas_payments (reported_by);
CREATE INDEX saas_payments_reviewed_by_idx ON public.saas_payments (reviewed_by);

-- Running totals of usage_events. Writers take any unlocked row or add one, so two shipments
-- created at the same time never wait for each other. A total is the sum of the rows.
CREATE TABLE public.saas_usage_counters (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL,
  period_start DATE NOT NULL,
  quantity NUMERIC NOT NULL
);
CREATE INDEX saas_usage_counters_total_idx ON public.saas_usage_counters (organization_id, metric_key, period_start);

-- Only the functions below (owned by the migration role) reach these tables.
ALTER TABLE public.saas_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_plan_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_subscription_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_billing_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_usage_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_entitlements, public.saas_plans, public.saas_plan_versions,
  public.saas_subscriptions, public.saas_subscription_events, public.saas_billing_profiles,
  public.saas_payment_methods, public.saas_invoices, public.saas_payments, public.saas_usage_counters
  FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY saas_entitlements_internal ON public.saas_entitlements AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_plans_internal ON public.saas_plans AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_plan_versions_internal ON public.saas_plan_versions AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_subscriptions_internal ON public.saas_subscriptions AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_subscription_events_internal ON public.saas_subscription_events AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_billing_profiles_internal ON public.saas_billing_profiles AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_payment_methods_internal ON public.saas_payment_methods AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_invoices_internal ON public.saas_invoices AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_payments_internal ON public.saas_payments AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_usage_counters_internal ON public.saas_usage_counters AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes) VALUES
  ('public', 'saas_entitlements', TRUE, TRUE, TRUE, 'Catalog of plan limits and features.'),
  ('public', 'saas_plans', TRUE, TRUE, TRUE, 'MasarX plans.'),
  ('public', 'saas_plan_versions', TRUE, TRUE, TRUE, 'Prices and limits of a plan. Published versions do not change.'),
  ('public', 'saas_subscriptions', TRUE, TRUE, TRUE, 'The MasarX subscription of each organization.'),
  ('public', 'saas_subscription_events', TRUE, FALSE, FALSE, 'Append-only subscription history.'),
  ('public', 'saas_billing_profiles', TRUE, TRUE, FALSE, 'Billing contact and tax details. Audit off: contact data.'),
  ('public', 'saas_payment_methods', TRUE, TRUE, FALSE, 'Ways to pay MasarX. Audit off: provider tokens.'),
  ('public', 'saas_invoices', TRUE, TRUE, TRUE, 'Invoices from MasarX to organizations.'),
  ('public', 'saas_payments', TRUE, TRUE, TRUE, 'Payments for MasarX invoices.'),
  ('public', 'saas_usage_counters', FALSE, FALSE, FALSE, 'Monthly totals of usage_events.')
ON CONFLICT (table_schema, table_name) DO UPDATE SET notes = EXCLUDED.notes, updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category) VALUES
  ('public', 'saas_entitlements', 'kind', 'saas_entitlement_kind'),
  ('public', 'saas_plans', 'status', 'saas_plan_status'),
  ('public', 'saas_subscriptions', 'status', 'saas_subscription_status'),
  ('public', 'saas_subscriptions', 'billing_interval', 'saas_billing_interval'),
  ('public', 'saas_subscriptions', 'scheduled_interval', 'saas_billing_interval'),
  ('public', 'saas_payment_methods', 'kind', 'saas_payment_kind'),
  ('public', 'saas_invoices', 'status', 'saas_invoice_status'),
  ('public', 'saas_payments', 'kind', 'saas_payment_kind'),
  ('public', 'saas_payments', 'status', 'saas_payment_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
SELECT public.apply_lookup_column_contracts('public');

CREATE FUNCTION public.saas_plan_version_immutable_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  IF OLD.published_at IS NOT NULL AND (NEW.plan_id, NEW.version, NEW.currency, NEW.price_month, NEW.price_year,
       NEW.trial_days, NEW.entitlements, NEW.published_at)
     IS DISTINCT FROM (OLD.plan_id, OLD.version, OLD.currency, OLD.price_month, OLD.price_year,
       OLD.trial_days, OLD.entitlements, OLD.published_at) THEN
    RAISE EXCEPTION 'A published plan version cannot change' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.saas_plan_version_immutable_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER saas_plan_versions_immutable BEFORE UPDATE ON public.saas_plan_versions
  FOR EACH ROW EXECUTE FUNCTION public.saas_plan_version_immutable_v1();

-------------------------------------------------------------------------------
-- 3) Catalog rows. Plans start as drafts without prices: platform staff price and publish them.
-------------------------------------------------------------------------------
INSERT INTO public.saas_entitlements (key, kind, name_en, name_ar, source_filter, sort_order) VALUES
  ('shipments.created', 'meter', 'Shipments per month', 'الشحنات في الشهر', '{}', 10),
  ('users.active', 'gauge', 'Team members', 'أعضاء الفريق', '{"exclude_user_types":["driver","fieldops_money_driver"]}', 20),
  ('drivers.active', 'gauge', 'Drivers', 'السائقون', '{"user_types":["driver","fieldops_money_driver"]}', 30),
  ('branches.active', 'gauge', 'Branches', 'الفروع', '{}', 40),
  ('clients.active', 'gauge', 'Clients', 'العملاء', '{}', 50);

WITH plan AS (
  INSERT INTO public.saas_plans (plan_key, name_en, name_ar, description_en, description_ar, is_public, sort_order) VALUES
    ('starter', 'Starter', 'البداية', 'For one city or a small fleet', 'لمدينة واحدة أو أسطول صغير', TRUE, 10),
    ('growth', 'Growth', 'النمو', 'For several branches', 'لعدة فروع', TRUE, 20),
    ('enterprise', 'Enterprise', 'المؤسسات', 'For high volume, with agreed limits', 'للأحجام الكبيرة بحدود متفق عليها', TRUE, 30)
  RETURNING id, plan_key
)
INSERT INTO public.saas_plan_versions (plan_id, version, entitlements)
SELECT plan.id, 1, limits.value::jsonb
FROM plan JOIN (VALUES
  ('starter', '{"shipments.created":2000,"users.active":10,"drivers.active":25,"branches.active":2,"clients.active":20}'),
  ('growth', '{"shipments.created":20000,"users.active":50,"drivers.active":200,"branches.active":15,"clients.active":200}'),
  ('enterprise', '{"shipments.created":null,"users.active":null,"drivers.active":null,"branches.active":null,"clients.active":null}')
) AS limits(plan_key, value) USING (plan_key);

-------------------------------------------------------------------------------
-- 4) Billing settings (platform-wide) and capabilities
-------------------------------------------------------------------------------
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting, safe_missing_behavior, allowed_scopes
) VALUES (
  'saas_billing_policy', 'Tax, payment terms, seller details and bank account on MasarX invoices.',
  TRUE, TRUE, FALSE, 'hard_fail', '["global"]'::jsonb
) ON CONFLICT (category) DO NOTHING;
INSERT INTO public.schema_registry (category, version, schema, description, is_active) VALUES (
  'saas_billing_policy', 1,
  '{"type":"object","additionalProperties":false,
    "required":["tax_rate","payment_terms_days","grace_days","invoice_prefix","seller","bank_transfer"],
    "properties":{
      "tax_rate":{"type":"number","minimum":0,"maximum":1},
      "payment_terms_days":{"type":"integer","minimum":0,"maximum":120},
      "grace_days":{"type":"integer","minimum":0,"maximum":120},
      "invoice_prefix":{"type":"string","pattern":"^[A-Z0-9]{1,10}$"},
      "seller":{"type":"object","additionalProperties":false,"properties":{
        "legal_name":{"type":"string"},"vat_number":{"type":"string"},"address":{"type":"string"},"email":{"type":"string"}}},
      "bank_transfer":{"type":"object","additionalProperties":false,"properties":{
        "bank_name":{"type":"string"},"account_name":{"type":"string"},"iban":{"type":"string"}}}}}'::jsonb,
  'MasarX billing policy', TRUE
) ON CONFLICT (category, version) DO NOTHING;

DO $settings$
DECLARE
  v_row RECORD;
  v_actor CONSTANT TEXT := 'migration:20261225140000_saas_plans_subscriptions_v1.sql';
BEGIN
  PERFORM public.upsert_settings_value_v1('saas_billing_policy', 'global', NULL,
    '{"tax_rate":0.15,"payment_terms_days":14,"grace_days":14,"invoice_prefix":"MX","seller":{},"bank_transfer":{}}'::jsonb,
    v_actor, 1, 'Register MasarX billing settings');

  -- Organization administrators manage their own plan. Finance viewers read it. Platform staff hold '*'.
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version,
      jsonb_set(
        CASE WHEN s.scope_type = 'global' THEN jsonb_set(sv.value, '{capabilities}',
          COALESCE(sv.value->'capabilities', '[]'::jsonb) || (
            SELECT COALESCE(jsonb_agg(cap.item), '[]'::jsonb)
            FROM jsonb_array_elements('[
              {"key":"saas_billing.read","label":"View plan and billing","category":"saas_billing"},
              {"key":"saas_billing.write","label":"Manage plan and billing","category":"saas_billing"},
              {"key":"saas_plans.read","label":"View all plans and subscriptions","category":"saas_plans"},
              {"key":"saas_plans.write","label":"Manage all plans and subscriptions","category":"saas_plans"}]'::jsonb) AS cap(item)
            WHERE NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(COALESCE(sv.value->'capabilities', '[]'::jsonb)) AS held(item)
              WHERE held.item->>'key' = cap.item->>'key'))) ELSE sv.value END,
        '{roles}', revised.roles) AS value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(
        CASE WHEN role->>'key' IN ('ops_admin', 'finance_viewer') AND NOT COALESCE(role->'capability_keys' ? '*', FALSE)
          THEN jsonb_set(role, '{capability_keys}', (
            SELECT jsonb_agg(DISTINCT key) FROM (
              SELECT jsonb_array_elements_text(COALESCE(role->'capability_keys', '[]'::jsonb)) AS key
              UNION ALL SELECT 'saas_billing.read'
              UNION ALL SELECT 'saas_billing.write' WHERE role->>'key' = 'ops_admin'
            ) AS keys))
          ELSE role END ORDER BY position) AS roles
      FROM jsonb_array_elements(sv.value->'roles') WITH ORDINALITY AS items(role, position)
    ) AS revised
    WHERE s.category = 'access_control_policy' AND jsonb_typeof(sv.value->'roles') = 'array' AND revised.roles IS NOT NULL
  LOOP
    PERFORM public.upsert_settings_value_v1('access_control_policy', v_row.scope_type, v_row.scope_id, v_row.value,
      v_actor, v_row.schema_version, 'Register plan and billing capabilities');
  END LOOP;
END;
$settings$;

-- The same capabilities as RBAC permissions, so role grants can carry them.
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status, metadata)
SELECT d.id, v.value, v.label, 'Access policy capability mirrored for RBAC grant materialization', 10000, FALSE, 'active',
  jsonb_build_object('settings_category', 'access_control_policy', 'capability_key', v.value)
FROM public.lookup_definitions d
CROSS JOIN (VALUES
  ('saas_billing.read', 'View plan and billing'),
  ('saas_billing.write', 'Manage plan and billing'),
  ('saas_plans.read', 'View all plans and subscriptions'),
  ('saas_plans.write', 'Manage all plans and subscriptions')
) AS v(value, label)
WHERE d.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- The super_admin template holds every permission. Staff functions also require a platform user, so an
-- organization's own super admin still cannot reach MasarX's plans.
INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT t.id, p.id, '{"seed":true}'::jsonb
FROM public.rbac_role_templates t
JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
JOIN public.lookup_values p ON p.lookup_definition_id = d.id
WHERE t.key = 'super_admin' AND p.value IN ('saas_billing.read', 'saas_billing.write', 'saas_plans.read', 'saas_plans.write')
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id, metadata)
SELECT r.organization_id, r.id, tp.permission_id, tp.metadata
FROM public.rbac_roles r
JOIN public.rbac_role_templates t ON t.key = r.key
JOIN public.rbac_role_template_permissions tp ON tp.role_template_id = t.id
JOIN public.lookup_values p ON p.id = tp.permission_id
WHERE t.key = 'super_admin' AND r.is_active AND p.value IN ('saas_billing.read', 'saas_billing.write', 'saas_plans.read', 'saas_plans.write')
ON CONFLICT DO NOTHING;

COMMIT;

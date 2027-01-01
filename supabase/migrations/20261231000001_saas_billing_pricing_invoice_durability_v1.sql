-- BILL-06, BILL-09, BILL-13 and BILL-16.
-- Currency changes require an explicit billing policy. Invoice issuance and the
-- hourly runner are idempotent and retain retry state for operator recovery.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-------------------------------------------------------------------------------
-- Durable invoice identity and billing-run receipts
-------------------------------------------------------------------------------
ALTER TABLE public.saas_invoices ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
UPDATE public.saas_invoices
SET idempotency_key = 'legacy:' || id::text
WHERE idempotency_key IS NULL;
ALTER TABLE public.saas_invoices ALTER COLUMN idempotency_key SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS saas_invoices_idempotency_key_uidx
  ON public.saas_invoices (idempotency_key);
COMMENT ON COLUMN public.saas_invoices.idempotency_key IS
  'Stable organization, line-kind and period key. Reissuing the same period returns the existing invoice.';

CREATE TABLE IF NOT EXISTS public.saas_billing_run_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key TEXT NOT NULL UNIQUE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  subscription_period_end TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ,
  last_error_code TEXT,
  last_error_detail TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saas_billing_run_receipts_retry_idx
  ON public.saas_billing_run_receipts (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS saas_billing_run_receipts_org_idx
  ON public.saas_billing_run_receipts (organization_id, subscription_period_end DESC);
ALTER TABLE public.saas_billing_run_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_billing_run_receipts FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY saas_billing_run_receipts_internal ON public.saas_billing_run_receipts
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
COMMENT ON TABLE public.saas_billing_run_receipts IS
  'Durable per-subscription-period billing runner receipt with bounded retry and dead-letter state.';

-- Keep the receipt schema in the shared table contract and use the row-driven
-- lookup trigger for lifecycle values. The explicit trigger also protects
-- deployments where the contract repair runs after this migration.
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required,
  audit_enabled, notes)
VALUES ('public', 'saas_billing_run_receipts', TRUE, TRUE, TRUE,
  'Durable idempotent billing-run receipt and retry state.')
ON CONFLICT (table_schema, table_name) DO UPDATE
  SET created_at_required = EXCLUDED.created_at_required,
      updated_at_required = EXCLUDED.updated_at_required,
      audit_enabled = EXCLUDED.audit_enabled,
      notes = EXCLUDED.notes,
      updated_at = now();
SELECT public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();
DROP TRIGGER IF EXISTS trg_saas_billing_run_receipts_set_updated_at
  ON public.saas_billing_run_receipts;
CREATE TRIGGER trg_saas_billing_run_receipts_set_updated_at
  BEFORE UPDATE ON public.saas_billing_run_receipts
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('saas_billing_run_receipt_status', 'Lifecycle of a durable billing runner receipt',
  'finance', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT d.id, v.value, v.label, v.description, v.sort_order, v.is_default, 'active'
FROM public.lookup_definitions d
JOIN (VALUES
  ('processing', 'Processing', 'The billing attempt is in progress', 10, FALSE),
  ('succeeded', 'Succeeded', 'The billing attempt completed successfully', 20, FALSE),
  ('retry', 'Retry', 'The billing attempt will be retried', 30, FALSE),
  ('dead_letter', 'Dead letter', 'The billing attempt exhausted retries', 40, FALSE)
) AS v(value, label, description, sort_order, is_default)
  ON d.category = 'saas_billing_run_receipt_status'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'saas_billing_run_receipts', 'status', 'saas_billing_run_receipt_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
SELECT public.apply_lookup_column_contracts('public');

-------------------------------------------------------------------------------
-- Version the policy so FX behavior is explicit and validated at the trust boundary.
-------------------------------------------------------------------------------
INSERT INTO public.schema_registry (category, version, schema, description, is_active)
VALUES (
  'saas_billing_policy', 2,
  '{"type":"object","additionalProperties":false,
    "required":["tax_rate","payment_terms_days","grace_days","invoice_prefix","seller","bank_transfer","fx_policy"],
    "properties":{
      "tax_rate":{"type":"number","minimum":0,"maximum":1},
      "payment_terms_days":{"type":"integer","minimum":0,"maximum":120},
      "grace_days":{"type":"integer","minimum":0,"maximum":120},
      "invoice_prefix":{"type":"string","pattern":"^[A-Z0-9]{1,10}$"},
      "seller":{"type":"object","additionalProperties":false,"properties":{"legal_name":{"type":"string"},"vat_number":{"type":"string"},"address":{"type":"string"},"email":{"type":"string"}}},
      "bank_transfer":{"type":"object","additionalProperties":false,"properties":{"bank_name":{"type":"string"},"account_name":{"type":"string"},"iban":{"type":"string"}}},
      "fx_policy":{"type":"object","additionalProperties":false,"required":["mode","rates"],"properties":{"mode":{"type":"string","enum":["same_currency","explicit_rates"]},"rates":{"type":"object","additionalProperties":{"type":"number","exclusiveMinimum":0}}}}
    }}'::jsonb,
  'MasarX billing policy with explicit currency compatibility and FX rates', TRUE
)
ON CONFLICT (category, version) DO UPDATE SET
  schema = EXCLUDED.schema,
  description = EXCLUDED.description,
  is_active = TRUE;
UPDATE public.schema_registry SET is_active = (version = 2)
WHERE category = 'saas_billing_policy';
DO $settings$
DECLARE
  v_policy JSONB := public.resolve_settings('saas_billing_policy', 'global', NULL);
BEGIN
  IF NOT (v_policy ? 'fx_policy') THEN
    PERFORM public.upsert_settings_value_v1(
      'saas_billing_policy', 'global', NULL,
      v_policy || jsonb_build_object('fx_policy', jsonb_build_object('mode', 'same_currency', 'rates', '{}'::jsonb)),
      'migration:20261231000001_saas_billing_pricing_invoice_durability_v1.sql', 2,
      'Make billing currency compatibility explicit');
  END IF;
END;
$settings$;

CREATE OR REPLACE FUNCTION public.saas_fx_rate_v1(p_from TEXT, p_to TEXT, p_policy JSONB)
RETURNS NUMERIC LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp AS $function$
  SELECT CASE
    WHEN NULLIF(btrim(p_from), '') IS NULL OR NULLIF(btrim(p_to), '') IS NULL
      OR p_policy IS NULL OR jsonb_typeof(p_policy->'fx_policy') IS DISTINCT FROM 'object'
      OR jsonb_typeof(p_policy->'fx_policy'->'rates') IS DISTINCT FROM 'object' THEN NULL::numeric
    WHEN upper(btrim(p_from)) = upper(btrim(p_to))
      AND p_policy->'fx_policy'->>'mode' IN ('same_currency', 'explicit_rates') THEN 1::numeric
    WHEN p_policy->'fx_policy'->>'mode' IS DISTINCT FROM 'explicit_rates' THEN NULL::numeric
    WHEN NULLIF(p_policy->'fx_policy'->'rates'->>(upper(btrim(p_from)) || '_' || upper(btrim(p_to))), '')
      ~ '^[0-9]+([.][0-9]+)?$'
      THEN (p_policy->'fx_policy'->'rates'->>(upper(btrim(p_from)) || '_' || upper(btrim(p_to))))::numeric
    ELSE NULL::numeric
  END;
$function$;
REVOKE ALL ON FUNCTION public.saas_fx_rate_v1(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- BILL-09. Invoice issuance is safe to retry for the same period and line kind.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.saas_issue_invoice_v1(
  p_org UUID, p_plan_version UUID, p_line_kind TEXT, p_amount NUMERIC,
  p_start TIMESTAMPTZ, p_end TIMESTAMPTZ, p_now TIMESTAMPTZ
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_policy JSONB := public.resolve_settings('saas_billing_policy', 'global', NULL);
  v_subtotal NUMERIC(14,2) := round(p_amount, 2);
  v_rate NUMERIC(6,4) := (v_policy->>'tax_rate')::numeric;
  v_tax NUMERIC(14,2);
  v_seq BIGINT;
  v_plan RECORD;
  v_id UUID;
  v_key TEXT := format('saas:%s:%s:%s:%s:%s', p_org, p_plan_version, p_line_kind,
    to_char(p_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(p_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
BEGIN
  IF v_subtotal IS NULL OR v_subtotal <= 0 THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_key, 0));
  SELECT id INTO v_id FROM public.saas_invoices WHERE idempotency_key = v_key;
  IF FOUND THEN RETURN v_id; END IF;
  v_tax := round(v_subtotal * v_rate, 2);
  SELECT p.name_en, p.name_ar, v.currency INTO v_plan
  FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id
  WHERE v.id = p_plan_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'saas_invoice_plan_not_found' USING ERRCODE = '22023';
  END IF;
  -- Invoice numbers have no gaps, so issuing takes turns.
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_invoice_number', 0));
  SELECT COALESCE(max(sequence_no), 0) + 1 INTO v_seq FROM public.saas_invoices;
  INSERT INTO public.saas_invoices (organization_id, sequence_no, invoice_number, idempotency_key,
    plan_version_id, lines, currency, subtotal, tax_rate, tax_amount, total, seller, buyer,
    period_start, period_end, issued_at, due_at)
  SELECT p_org, v_seq, (v_policy->>'invoice_prefix') || '-' || lpad(v_seq::text, 6, '0'), v_key,
    p_plan_version, jsonb_build_array(jsonb_build_object('kind', p_line_kind,
      'plan_name_en', v_plan.name_en, 'plan_name_ar', v_plan.name_ar, 'amount', v_subtotal)),
    v_plan.currency, v_subtotal, v_rate, v_tax, v_subtotal + v_tax, v_policy->'seller',
    jsonb_strip_nulls(jsonb_build_object('legal_name', COALESCE(b.legal_name, o.name),
      'vat_number', b.vat_number, 'address', b.address, 'billing_email', b.billing_email,
      'purchase_reference', b.purchase_reference)), p_start, p_end, p_now,
    p_now + make_interval(days => (v_policy->>'payment_terms_days')::integer)
  FROM public.organizations o LEFT JOIN public.saas_billing_profiles b ON b.organization_id = o.id
  WHERE o.id = p_org
  RETURNING id INTO v_id;
  PERFORM public.saas_log_event_v1(p_org, 'invoice.issued', p_plan_version,
    jsonb_build_object('invoice_id', v_id, 'kind', p_line_kind, 'total', v_subtotal + v_tax));
  RETURN v_id;
END;
$function$;

-------------------------------------------------------------------------------
-- BILL-16. Cursor pagination is keyset based on the immutable invoice ordering.
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.saas_invoices_json_v1(UUID, TEXT, INTEGER);
CREATE OR REPLACE FUNCTION public.saas_invoices_json_v1(
  p_organization_id UUID, p_status TEXT, p_limit INTEGER, p_cursor TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_cursor JSONB;
  v_issued_at TIMESTAMPTZ;
  v_sequence_no BIGINT;
  v_row RECORD;
  v_rows JSONB := '[]'::jsonb;
  v_count INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
  v_last_issued_at TIMESTAMPTZ;
  v_last_sequence_no BIGINT;
  v_next_cursor TEXT;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'saas_invoice_limit_invalid' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(p_cursor, '') IS NOT NULL THEN
    BEGIN
      v_cursor := convert_from(decode(p_cursor, 'base64'), 'UTF8')::jsonb;
      v_issued_at := (v_cursor->>'issued_at')::timestamptz;
      v_sequence_no := (v_cursor->>'sequence_no')::bigint;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'saas_invoice_cursor_invalid' USING ERRCODE = '22023';
    END;
    IF v_issued_at IS NULL OR v_sequence_no IS NULL THEN
      RAISE EXCEPTION 'saas_invoice_cursor_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  FOR v_row IN
    SELECT i.issued_at, i.sequence_no,
      jsonb_build_object('id', i.id, 'organization_id', i.organization_id, 'organization_name', o.name,
        'invoice_number', i.invoice_number, 'status', i.status, 'lines', i.lines, 'currency', i.currency,
        'subtotal', i.subtotal, 'tax_rate', i.tax_rate, 'tax_amount', i.tax_amount, 'total', i.total,
        'seller', i.seller, 'buyer', i.buyer, 'period_start', i.period_start, 'period_end', i.period_end,
        'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at, 'void_reason', i.void_reason,
        'overdue', i.status = 'open' AND i.due_at < now(),
        'payment', (SELECT jsonb_build_object('id', y.id, 'status', y.status, 'kind', y.kind,
          'reference', y.reference, 'reported_at', y.created_at, 'review_note', y.review_note)
          FROM public.saas_payments y WHERE y.invoice_id = i.id ORDER BY y.created_at DESC LIMIT 1)) AS item
    FROM public.saas_invoices i JOIN public.organizations o ON o.id = i.organization_id
    WHERE (p_organization_id IS NULL OR i.organization_id = p_organization_id)
      AND (p_status IS NULL OR i.status = p_status)
      AND (v_issued_at IS NULL OR (i.issued_at, i.sequence_no) < (v_issued_at, v_sequence_no))
    ORDER BY i.issued_at DESC, i.sequence_no DESC LIMIT p_limit + 1
  LOOP
    v_count := v_count + 1;
    IF v_count <= p_limit THEN
      v_rows := v_rows || jsonb_build_array(v_row.item);
      v_last_issued_at := v_row.issued_at;
      v_last_sequence_no := v_row.sequence_no;
    ELSE
      v_has_more := TRUE;
    END IF;
  END LOOP;
  IF v_has_more THEN
    v_next_cursor := encode(convert_to(jsonb_build_object(
      'issued_at', v_last_issued_at, 'sequence_no', v_last_sequence_no)::text, 'UTF8'), 'base64');
  END IF;
  RETURN jsonb_build_object('rows', v_rows, 'has_more', v_has_more, 'cursor', v_next_cursor);
END;
$function$;

-------------------------------------------------------------------------------
-- BILL-06 and BILL-13. Quote currency compatibility is policy driven and actor
-- readbacks contain IDs only.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.saas_plan_change_quote_v1(
  p_org UUID, p_plan_version UUID, p_interval TEXT, p_now TIMESTAMPTZ
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_target RECORD;
  v_current_currency TEXT;
  v_policy JSONB := public.resolve_settings('saas_billing_policy', 'global', NULL);
  v_price NUMERIC := public.saas_price_v1(p_plan_version, p_interval);
  v_old_price NUMERIC;
  v_fx_rate NUMERIC := 1;
  v_tax NUMERIC := (v_policy->>'tax_rate')::numeric;
  v_charge NUMERIC := 0;
  v_effect TEXT;
  v_at TIMESTAMPTZ := p_now;
  v_has_sub BOOLEAN;
BEGIN
  SELECT v.trial_days, v.currency INTO v_target
  FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id
  WHERE v.id = p_plan_version AND p.status = 'active' AND p.is_public AND v.published_at IS NOT NULL
    AND v.version = (SELECT max(version) FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL);
  IF NOT FOUND OR v_price IS NULL THEN
    RAISE EXCEPTION 'saas_plan_unavailable' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = p_org;
  v_has_sub := FOUND;
  IF v_has_sub THEN
    SELECT v.currency INTO v_current_currency
    FROM public.saas_plan_versions v WHERE v.id = v_sub.plan_version_id;
    v_fx_rate := public.saas_fx_rate_v1(v_current_currency, v_target.currency, v_policy);
    IF v_fx_rate IS NULL OR v_fx_rate <= 0 THEN
      RAISE EXCEPTION 'saas_fx_currency_mismatch' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF NOT v_has_sub THEN
    v_effect := CASE WHEN v_target.trial_days > 0 THEN 'start_trial' ELSE 'start' END;
    v_charge := CASE WHEN v_target.trial_days > 0 THEN 0 ELSE v_price END;
  ELSIF EXISTS (SELECT 1 FROM public.saas_invoices WHERE organization_id = p_org AND status = 'open' AND due_at < p_now) THEN
    RAISE EXCEPTION 'saas_plan_change_late_invoice' USING ERRCODE = '55000';
  ELSIF v_sub.status = 'canceled' THEN
    v_effect := 'start';
    v_charge := v_price;
  ELSIF v_sub.plan_version_id = p_plan_version AND v_sub.billing_interval = p_interval THEN
    RAISE EXCEPTION 'saas_plan_already_current' USING ERRCODE = '22023';
  ELSIF v_sub.status = 'trialing' THEN
    v_effect := 'switch_trial';
  ELSE
    v_old_price := COALESCE(v_sub.custom_price, public.saas_price_v1(v_sub.plan_version_id, v_sub.billing_interval)) * v_fx_rate;
    IF v_sub.billing_interval = p_interval AND v_price > v_old_price THEN
      v_effect := 'upgrade_now';
      v_charge := round((v_price - v_old_price) * GREATEST(extract(epoch FROM v_sub.current_period_end - p_now), 0)::numeric
        / extract(epoch FROM v_sub.current_period_end - v_sub.current_period_start)::numeric, 2);
    ELSE
      v_effect := 'at_period_end';
      v_at := v_sub.current_period_end;
    END IF;
  END IF;
  RETURN jsonb_build_object('effect', v_effect, 'effective_at', v_at, 'currency', v_target.currency, 'price', v_price,
    'trial_days', v_target.trial_days, 'charge_now', v_charge, 'tax_now', round(v_charge * v_tax, 2),
    'total_now', v_charge + round(v_charge * v_tax, 2), 'subscription_version', COALESCE(v_sub.version, 0),
    'over_limits', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', e.key, 'name_en', e.name_en, 'name_ar', e.name_ar,
      'used', use.used, 'limit', use.max)), '[]'::jsonb)
      FROM public.saas_entitlements e JOIN public.saas_plan_versions v ON v.id = p_plan_version
      CROSS JOIN LATERAL (SELECT public.saas_entitlement_usage_v1(p_org, e.key) AS used,
        CASE WHEN e.kind <> 'feature' THEN (v.entitlements->>e.key)::numeric END AS max) AS use
      WHERE e.is_active AND use.used > use.max));
END;
$function$;

-- Keep existing overview consumers on an array while exposing the cursor RPC directly.
CREATE OR REPLACE FUNCTION api.saas_billing_overview_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_invoice_page JSONB;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
  IF v_org IS NULL OR public.current_user_scope_type() NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'Plan and billing needs an organization' USING ERRCODE = '42501';
  END IF;
  v_invoice_page := public.saas_invoices_json_v1(v_org, NULL, 200, NULL);
  RETURN public.saas_organization_plan_summary_v1(v_org) || jsonb_build_object(
    'organization_id', v_org,
    'plans', (SELECT COALESCE(jsonb_agg(public.saas_plan_version_json_v1(latest.id) ORDER BY p.sort_order, p.plan_key), '[]'::jsonb)
      FROM public.saas_plans p CROSS JOIN LATERAL (SELECT id FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL ORDER BY version DESC LIMIT 1) latest
      WHERE p.status = 'active' AND p.is_public),
    'invoices', v_invoice_page->'rows', 'invoice_page', v_invoice_page,
    'payment_methods', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'label', label, 'card_last4', card_last4, 'card_expires_on', card_expires_on, 'is_default', is_default) ORDER BY is_default DESC, created_at), '[]'::jsonb) FROM public.saas_payment_methods WHERE organization_id = v_org),
    'profile', (SELECT jsonb_build_object('legal_name', legal_name, 'vat_number', vat_number, 'billing_email', billing_email, 'address', address, 'purchase_reference', purchase_reference) FROM public.saas_billing_profiles WHERE organization_id = v_org),
    'bank_transfer', public.resolve_settings('saas_billing_policy', 'global', NULL)->'bank_transfer',
    'tax_rate', public.resolve_settings('saas_billing_policy', 'global', NULL)->'tax_rate',
    'events', (SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC), '[]'::jsonb) FROM (
      SELECT e.created_at, jsonb_build_object('id', e.id, 'event_type', e.event_type, 'created_at', e.created_at,
        'actor_user_id', e.actor_user_id, 'plan_name_en', p.name_en, 'plan_name_ar', p.name_ar) AS item
      FROM public.saas_subscription_events e LEFT JOIN public.saas_plan_versions v ON v.id = e.plan_version_id
      LEFT JOIN public.saas_plans p ON p.id = v.plan_id WHERE e.organization_id = v_org
      ORDER BY e.created_at DESC LIMIT 50) recent));
END;
$function$;

CREATE OR REPLACE FUNCTION api.saas_admin_overview_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.read');
  RETURN jsonb_build_object(
    'entitlements', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', key, 'kind', kind, 'name_en', name_en, 'name_ar', name_ar) ORDER BY sort_order, key), '[]'::jsonb) FROM public.saas_entitlements WHERE is_active),
    'plans', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'plan_key', p.plan_key, 'name_en', p.name_en, 'name_ar', p.name_ar, 'description_en', p.description_en, 'description_ar', p.description_ar, 'status', p.status, 'is_public', p.is_public, 'is_default', p.is_default, 'sort_order', p.sort_order, 'published', (SELECT public.saas_plan_version_json_v1(v.id) FROM public.saas_plan_versions v WHERE v.plan_id = p.id AND v.published_at IS NOT NULL ORDER BY v.version DESC LIMIT 1), 'draft', (SELECT public.saas_plan_version_json_v1(v.id) FROM public.saas_plan_versions v WHERE v.plan_id = p.id AND v.published_at IS NULL), 'subscribers', (SELECT count(*) FROM public.saas_subscriptions s JOIN public.saas_plan_versions v ON v.id = s.plan_version_id WHERE v.plan_id = p.id AND s.status <> 'canceled')) ORDER BY p.sort_order, p.plan_key), '[]'::jsonb) FROM public.saas_plans p),
    'subscriptions', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', o.id, 'organization_name', o.name, 'status', COALESCE(s.status, 'none'), 'plan_version_id', s.plan_version_id, 'plan_name_en', p.name_en, 'plan_name_ar', p.name_ar, 'plan_version', v.version, 'billing_interval', s.billing_interval, 'currency', v.currency, 'price', COALESCE(s.custom_price, CASE s.billing_interval WHEN 'year' THEN v.price_year ELSE v.price_month END), 'custom_price', s.custom_price, 'current_period_end', s.current_period_end, 'cancel_at_period_end', COALESCE(s.cancel_at_period_end, FALSE), 'unpaid', COALESCE(due.unpaid, 0)) ORDER BY o.name), '[]'::jsonb) FROM public.organizations o LEFT JOIN public.saas_subscriptions s ON s.organization_id = o.id LEFT JOIN public.saas_plan_versions v ON v.id = s.plan_version_id LEFT JOIN public.saas_plans p ON p.id = v.plan_id LEFT JOIN (SELECT organization_id, sum(total) AS unpaid FROM public.saas_invoices WHERE status = 'open' GROUP BY organization_id) due ON due.organization_id = o.id),
    'invoices', (public.saas_invoices_json_v1(NULL, NULL, 500, NULL)->'rows'),
    'billing_policy', public.resolve_settings('saas_billing_policy', 'global', NULL),
    'enforced', public.resolve_settings('saas_entitlements_policy', 'global', NULL)->>'enforcement_mode' = 'hard_fail');
END;
$function$;

-- Expose the keyset page through the API schema. Tenant callers can only read
-- their own organization. Platform callers may request one organization or all.
CREATE OR REPLACE FUNCTION api.saas_invoices_json_v1(
  p_organization_id UUID DEFAULT NULL, p_status TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 50, p_cursor TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_scope TEXT := public.current_user_scope_type();
  v_org UUID := public.current_user_org_id();
  v_requested UUID := p_organization_id;
BEGIN
  IF v_scope = 'platform' THEN
    PERFORM public.assert_capability_v1('saas_plans.read');
  ELSE
    PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
    IF v_org IS NULL OR (v_requested IS NOT NULL AND v_requested <> v_org) THEN
      RAISE EXCEPTION 'Billing invoices need the caller''s organization' USING ERRCODE = '42501';
    END IF;
    v_requested := v_org;
  END IF;
  RETURN public.saas_invoices_json_v1(v_requested, p_status, p_limit, p_cursor);
END;
$function$;

-------------------------------------------------------------------------------
-- Grants for new overload and receipt-backed implementation.
-------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.saas_invoices_json_v1(UUID, TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_issue_invoice_v1(UUID, UUID, TEXT, NUMERIC, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_plan_change_quote_v1(UUID, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_billing_overview_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_admin_overview_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_invoices_json_v1(UUID, TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_organization_plan_summary_v1(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION api.saas_billing_overview_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_admin_overview_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_invoices_json_v1(UUID, TEXT, INTEGER, TEXT) TO authenticated;

COMMIT;

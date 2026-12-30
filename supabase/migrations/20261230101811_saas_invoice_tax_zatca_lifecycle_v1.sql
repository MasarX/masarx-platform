-- BILL-08 / Epic #3000 PR 1F
-- Jurisdictional tax rows and a fail-closed VAT/ZATCA invoice lifecycle.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Row-driven tax configuration and lifecycle lookups.
-------------------------------------------------------------------------------
CREATE TABLE public.saas_tax_jurisdiction_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code = lower(btrim(code)) AND code <> ''),
  country_code TEXT NOT NULL CHECK (country_code = upper(btrim(country_code)) AND length(country_code) = 2),
  currency TEXT NOT NULL CHECK (currency = upper(btrim(currency)) AND length(currency) = 3),
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  vat_number_pattern TEXT NOT NULL CHECK (length(vat_number_pattern) BETWEEN 1 AND 200),
  default_rate NUMERIC(9,6) NOT NULL CHECK (default_rate >= 0 AND default_rate <= 1),
  tax_code TEXT NOT NULL CHECK (tax_code = lower(btrim(tax_code)) AND tax_code <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.saas_tax_jurisdiction_templates
  (code, country_code, currency, name_en, name_ar, vat_number_pattern, default_rate, tax_code)
VALUES
  ('sa', 'SA', 'SAR', 'Saudi Arabia VAT', 'ضريبة القيمة المضافة في المملكة العربية السعودية', '^3[0-9]{13}3$', 0.15, 'vat')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE public.saas_tax_jurisdictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (code = lower(btrim(code)) AND code <> ''),
  country_code TEXT NOT NULL CHECK (country_code = upper(btrim(country_code)) AND length(country_code) = 2),
  currency TEXT NOT NULL CHECK (currency = upper(btrim(currency)) AND length(currency) = 3),
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  vat_number_pattern TEXT NOT NULL CHECK (length(vat_number_pattern) BETWEEN 1 AND 200),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active_from DATE NOT NULL DEFAULT CURRENT_DATE,
  active_to DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  CHECK (active_to IS NULL OR active_to >= active_from)
);
CREATE UNIQUE INDEX saas_tax_jurisdictions_default_idx
  ON public.saas_tax_jurisdictions (organization_id) WHERE is_default;
CREATE INDEX saas_tax_jurisdictions_org_idx
  ON public.saas_tax_jurisdictions (organization_id, currency, active_from DESC);

CREATE TABLE public.saas_tax_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jurisdiction_id UUID NOT NULL REFERENCES public.saas_tax_jurisdictions(id) ON DELETE CASCADE,
  tax_code TEXT NOT NULL CHECK (tax_code = lower(btrim(tax_code)) AND tax_code <> ''),
  label_en TEXT NOT NULL CHECK (btrim(label_en) <> ''),
  label_ar TEXT NOT NULL CHECK (btrim(label_ar) <> ''),
  rate NUMERIC(9,6) NOT NULL CHECK (rate >= 0 AND rate <= 1),
  currency TEXT NOT NULL CHECK (currency = upper(btrim(currency)) AND length(currency) = 3),
  effective_from DATE NOT NULL,
  effective_to DATE,
  exemption_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  reverse_charge_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (jurisdiction_id, tax_code, effective_from),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX saas_tax_rates_active_idx
  ON public.saas_tax_rates (jurisdiction_id, currency, effective_from DESC);

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES
  ('saas_tax_treatment', 'Tax treatment captured on a SaaS invoice.', 'finance', 'tier_1', TRUE),
  ('saas_zatca_status', 'ZATCA e-invoice lifecycle state.', 'finance', 'tier_1', TRUE),
  ('saas_tax_exemption_code', 'Validated tax exemption reason codes.', 'finance', 'tier_1', TRUE)
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, metadata)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, v.is_default, v.metadata::jsonb
FROM public.lookup_definitions ld
CROSS JOIN (VALUES
  ('standard', 'Standard VAT', 'Tax at the effective jurisdiction rate.', 10, TRUE, '{}'),
  ('exempt', 'Exempt', 'A validated exemption with zero tax.', 20, FALSE, '{}'),
  ('reverse_charge', 'Reverse charge', 'The buyer accounts for tax with zero seller tax.', 30, FALSE, '{}')
) AS v(value, label, description, sort_order, is_default, metadata)
WHERE ld.category = 'saas_tax_treatment'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, metadata)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, FALSE, '{}'::jsonb
FROM public.lookup_definitions ld
CROSS JOIN (VALUES
  ('pending', 'Pending', 'Awaiting ZATCA preparation.', 10),
  ('prepared', 'Prepared', 'UUID, QR and XML are prepared.', 20),
  ('submitted', 'Submitted', 'Submitted to the configured ZATCA adapter.', 30),
  ('accepted', 'Accepted', 'Accepted by the configured ZATCA adapter.', 40),
  ('rejected', 'Rejected', 'Rejected with a safe reason code.', 50)
) AS v(value, label, description, sort_order)
WHERE ld.category = 'saas_zatca_status'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, metadata)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, FALSE, '{}'::jsonb
FROM public.lookup_definitions ld
CROSS JOIN (VALUES
  ('export', 'Export exemption', 'A validated export exemption.', 10),
  ('financial', 'Financial service exemption', 'A validated financial service exemption.', 20),
  ('healthcare', 'Healthcare exemption', 'A validated healthcare exemption.', 30)
) AS v(value, label, description, sort_order)
WHERE ld.category = 'saas_tax_exemption_code'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-------------------------------------------------------------------------------
-- 2) Invoice snapshots, tax rows and ZATCA lifecycle state.
-------------------------------------------------------------------------------
ALTER TABLE public.saas_invoices
  ADD COLUMN IF NOT EXISTS tax_jurisdiction_id UUID REFERENCES public.saas_tax_jurisdictions(id),
  ADD COLUMN IF NOT EXISTS tax_code TEXT,
  ADD COLUMN IF NOT EXISTS tax_treatment TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS tax_exemption_code TEXT,
  ADD COLUMN IF NOT EXISTS reverse_charge_reason TEXT,
  ADD COLUMN IF NOT EXISTS seller_vat_number TEXT,
  ADD COLUMN IF NOT EXISTS buyer_vat_number TEXT,
  ADD COLUMN IF NOT EXISTS zatca_uuid UUID,
  ADD COLUMN IF NOT EXISTS zatca_qr_code TEXT,
  ADD COLUMN IF NOT EXISTS zatca_xml TEXT,
  ADD COLUMN IF NOT EXISTS zatca_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS zatca_error_code TEXT,
  ADD COLUMN IF NOT EXISTS zatca_prepared_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zatca_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zatca_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zatca_rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zatca_lifecycle_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE public.saas_invoice_tax_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  tax_rate_id UUID REFERENCES public.saas_tax_rates(id) ON DELETE RESTRICT,
  jurisdiction_code TEXT NOT NULL CHECK (jurisdiction_code = lower(btrim(jurisdiction_code)) AND jurisdiction_code <> ''),
  tax_code TEXT NOT NULL CHECK (tax_code = lower(btrim(tax_code)) AND tax_code <> ''),
  treatment TEXT NOT NULL CHECK (treatment = lower(btrim(treatment)) AND treatment <> ''),
  rate NUMERIC(9,6) NOT NULL CHECK (rate >= 0 AND rate <= 1),
  taxable_amount NUMERIC(14,2) NOT NULL CHECK (taxable_amount >= 0),
  tax_amount NUMERIC(14,2) NOT NULL CHECK (tax_amount >= 0),
  currency TEXT NOT NULL CHECK (currency = upper(btrim(currency)) AND length(currency) = 3),
  exemption_code TEXT,
  reverse_charge_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, tax_code),
  CHECK ((treatment = 'exempt') = (exemption_code IS NOT NULL)),
  CHECK ((treatment = 'reverse_charge') = (reverse_charge_reason IS NOT NULL))
);
CREATE INDEX saas_invoice_tax_rows_org_idx ON public.saas_invoice_tax_rows (organization_id, created_at DESC);
CREATE INDEX saas_invoice_tax_rows_invoice_idx ON public.saas_invoice_tax_rows (invoice_id);

CREATE TABLE public.saas_invoice_zatca_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  from_status TEXT,
  to_status TEXT NOT NULL,
  operation_key TEXT,
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  reason_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, operation_key)
);
CREATE INDEX saas_invoice_zatca_events_org_idx ON public.saas_invoice_zatca_events (organization_id, created_at DESC);

ALTER TABLE public.saas_invoices
  ADD CONSTRAINT saas_invoices_tax_treatment_lookup_ck CHECK (tax_treatment = lower(btrim(tax_treatment)) AND tax_treatment <> ''),
  ADD CONSTRAINT saas_invoices_tax_code_ck CHECK (tax_code IS NULL OR tax_code = lower(btrim(tax_code))),
  ADD CONSTRAINT saas_invoices_zatca_status_ck CHECK (zatca_status = lower(btrim(zatca_status)) AND zatca_status <> ''),
  ADD CONSTRAINT saas_invoices_zatca_uuid_ck CHECK (zatca_status IN ('pending', 'rejected') OR zatca_uuid IS NOT NULL),
  ADD CONSTRAINT saas_invoices_zatca_payload_ck CHECK (
    zatca_status NOT IN ('prepared', 'submitted', 'accepted') OR (zatca_qr_code IS NOT NULL AND zatca_xml IS NOT NULL)
  ),
  ADD CONSTRAINT saas_invoices_zatca_version_ck CHECK (zatca_lifecycle_version >= 0);

ALTER TABLE public.saas_tax_jurisdiction_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_tax_jurisdictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_tax_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_invoice_tax_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_invoice_zatca_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_tax_jurisdiction_templates, public.saas_tax_jurisdictions,
  public.saas_tax_rates, public.saas_invoice_tax_rows, public.saas_invoice_zatca_events
  FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY saas_tax_jurisdiction_templates_internal ON public.saas_tax_jurisdiction_templates
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_tax_jurisdictions_internal ON public.saas_tax_jurisdictions
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_tax_rates_internal ON public.saas_tax_rates
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_invoice_tax_rows_internal ON public.saas_invoice_tax_rows
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_invoice_zatca_events_internal ON public.saas_invoice_zatca_events
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

-------------------------------------------------------------------------------
-- 3) Seed tenant rows and preserve existing invoice snapshots.
-------------------------------------------------------------------------------
INSERT INTO public.saas_tax_jurisdictions
  (organization_id, code, country_code, currency, name_en, name_ar, vat_number_pattern, is_default)
SELECT o.id, t.code, t.country_code, t.currency, t.name_en, t.name_ar, t.vat_number_pattern, TRUE
FROM public.organizations o
CROSS JOIN public.saas_tax_jurisdiction_templates t
WHERE t.code = 'sa'
ON CONFLICT (organization_id, code) DO NOTHING;

INSERT INTO public.saas_tax_rates
  (jurisdiction_id, tax_code, label_en, label_ar, rate, currency, effective_from, exemption_allowed, reverse_charge_allowed)
SELECT j.id, t.tax_code, 'Standard VAT', 'ضريبة القيمة المضافة القياسية',
  COALESCE((public.resolve_settings('saas_billing_policy', 'global', NULL)->>'tax_rate')::numeric, t.default_rate),
  j.currency, CURRENT_DATE, TRUE, TRUE
FROM public.saas_tax_jurisdictions j
JOIN public.saas_tax_jurisdiction_templates t ON t.code = j.code
WHERE NOT EXISTS (SELECT 1 FROM public.saas_tax_rates r WHERE r.jurisdiction_id = j.id AND r.tax_code = t.tax_code);

-- Existing invoices keep their recorded rate and currency. A legacy row is created only
-- when the old invoice currency has no tenant jurisdiction, then the new snapshot is set.
INSERT INTO public.saas_tax_jurisdictions
  (organization_id, code, country_code, currency, name_en, name_ar, vat_number_pattern, is_default)
SELECT DISTINCT i.organization_id, 'legacy_' || lower(i.currency), 'ZZ', upper(i.currency),
  'Legacy tax jurisdiction', 'الاختصاص الضريبي السابق', '^[0-9A-Za-z ./-]{1,50}$', FALSE
FROM public.saas_invoices i
WHERE NOT EXISTS (
  SELECT 1 FROM public.saas_tax_jurisdictions j
  WHERE j.organization_id = i.organization_id AND j.currency = upper(i.currency)
);
INSERT INTO public.saas_tax_rates
  (jurisdiction_id, tax_code, label_en, label_ar, rate, currency, effective_from, exemption_allowed, reverse_charge_allowed)
SELECT DISTINCT ON (i.organization_id, i.currency) j.id, 'legacy_vat', 'Legacy VAT', 'ضريبة القيمة المضافة السابقة',
  i.tax_rate, upper(i.currency), CURRENT_DATE, TRUE, TRUE
FROM public.saas_invoices i
JOIN public.saas_tax_jurisdictions j ON j.organization_id = i.organization_id AND j.currency = upper(i.currency)
WHERE NOT EXISTS (SELECT 1 FROM public.saas_tax_rates r WHERE r.jurisdiction_id = j.id AND r.tax_code = 'legacy_vat')
ORDER BY i.organization_id, i.currency, i.issued_at DESC;
UPDATE public.saas_invoices i
SET tax_jurisdiction_id = j.id,
    tax_code = r.tax_code,
    tax_treatment = 'standard',
    seller_vat_number = NULLIF(i.seller->>'vat_number', ''),
    buyer_vat_number = NULLIF(i.buyer->>'vat_number', ''),
    zatca_status = COALESCE(NULLIF(i.zatca_status, ''), 'pending')
FROM public.saas_tax_jurisdictions j
JOIN public.saas_tax_rates r ON r.jurisdiction_id = j.id AND r.currency = upper(i.currency)
WHERE i.tax_jurisdiction_id IS NULL
  AND j.organization_id = i.organization_id
  AND j.currency = upper(i.currency);

-------------------------------------------------------------------------------
-- 4) Tenant row seeding, validation and authoritative tax resolution.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_tax_ensure_organization_v1(p_organization_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_template public.saas_tax_jurisdiction_templates%ROWTYPE; v_jurisdiction UUID;
BEGIN
  SELECT * INTO v_template FROM public.saas_tax_jurisdiction_templates ORDER BY code LIMIT 1;
  IF v_template.id IS NULL THEN RAISE EXCEPTION 'saas_invoice:tax_template_missing' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.saas_tax_jurisdictions
    (organization_id, code, country_code, currency, name_en, name_ar, vat_number_pattern, is_default)
  VALUES (p_organization_id, v_template.code, v_template.country_code, v_template.currency, v_template.name_en,
    v_template.name_ar, v_template.vat_number_pattern, TRUE)
  ON CONFLICT (organization_id, code) DO NOTHING;
  SELECT id INTO v_jurisdiction FROM public.saas_tax_jurisdictions
   WHERE organization_id = p_organization_id AND code = v_template.code;
  INSERT INTO public.saas_tax_rates
    (jurisdiction_id, tax_code, label_en, label_ar, rate, currency, effective_from, exemption_allowed, reverse_charge_allowed)
  VALUES (v_jurisdiction, v_template.tax_code, 'Standard VAT', 'ضريبة القيمة المضافة القياسية', v_template.default_rate,
    v_template.currency, CURRENT_DATE, TRUE, TRUE)
  ON CONFLICT (jurisdiction_id, tax_code, effective_from) DO NOTHING;
END;
$function$;

CREATE FUNCTION public.saas_tax_seed_organization_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  PERFORM public.saas_tax_ensure_organization_v1(NEW.id);
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS saas_tax_seed_organization ON public.organizations;
CREATE TRIGGER saas_tax_seed_organization AFTER INSERT ON public.organizations
FOR EACH ROW EXECUTE FUNCTION public.saas_tax_seed_organization_v1();

-- The existing organization trigger can issue an invoice in the same statement.
-- Seed its tax rows explicitly before it delegates to the subscription path.
CREATE OR REPLACE FUNCTION public.saas_new_organization_plan_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_version RECORD;
BEGIN
  PERFORM public.saas_tax_ensure_organization_v1(NEW.id);
  SELECT v.id, v.trial_days, v.price_month INTO v_version
  FROM public.saas_plans p JOIN public.saas_plan_versions v ON v.plan_id = p.id
  WHERE p.is_default AND p.status = 'active' AND v.published_at IS NOT NULL
  ORDER BY v.version DESC LIMIT 1;
  IF FOUND THEN
    PERFORM public.saas_start_subscription_v1(NEW.id, v_version.id,
      CASE WHEN v_version.price_month IS NULL THEN 'year' ELSE 'month' END, NULL, v_version.trial_days, TRUE, now());
  END IF;
  RETURN NULL;
END;
$function$;

CREATE FUNCTION public.saas_tax_vat_valid_v1(p_jurisdiction_id UUID, p_vat TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT NULLIF(btrim(p_vat), '') IS NULL OR EXISTS (
    SELECT 1 FROM public.saas_tax_jurisdictions j
    WHERE j.id = p_jurisdiction_id AND btrim(p_vat) ~ j.vat_number_pattern
  );
$function$;

CREATE FUNCTION public.saas_tax_configuration_v1(p_org UUID, p_currency TEXT, p_at DATE DEFAULT CURRENT_DATE)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object('jurisdiction_id', j.id, 'code', j.code, 'country_code', j.country_code,
    'currency', j.currency, 'name_en', j.name_en, 'name_ar', j.name_ar, 'tax_rate_id', r.id,
    'tax_code', r.tax_code, 'rate', r.rate, 'label_en', r.label_en, 'label_ar', r.label_ar,
    'exemption_allowed', r.exemption_allowed, 'reverse_charge_allowed', r.reverse_charge_allowed)
  FROM public.saas_tax_jurisdictions j
  JOIN public.saas_tax_rates r ON r.jurisdiction_id = j.id AND r.currency = upper(p_currency)
    AND p_at >= r.effective_from AND (r.effective_to IS NULL OR p_at <= r.effective_to)
  WHERE j.organization_id = p_org AND j.currency = upper(p_currency) AND j.is_default
    AND p_at >= j.active_from AND (j.active_to IS NULL OR p_at <= j.active_to)
  ORDER BY r.effective_from DESC, r.created_at DESC LIMIT 1;
$function$;

CREATE FUNCTION public.saas_invoice_tax_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_j public.saas_tax_jurisdictions%ROWTYPE; v_r public.saas_tax_rates%ROWTYPE; v_treatment TEXT;
BEGIN
  v_treatment := lower(btrim(COALESCE(NEW.tax_treatment, '')));
  IF NOT EXISTS (SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
                 WHERE ld.category = 'saas_tax_treatment' AND lv.value = v_treatment) THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_treatment' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_j FROM public.saas_tax_jurisdictions WHERE id = NEW.tax_jurisdiction_id AND organization_id = NEW.organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'saas_invoice:invalid_tax_jurisdiction' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_r FROM public.saas_tax_rates WHERE id = (SELECT id FROM public.saas_tax_rates
    WHERE jurisdiction_id = v_j.id AND tax_code = NEW.tax_code AND currency = NEW.currency
      AND NEW.issued_at::date >= effective_from AND (effective_to IS NULL OR NEW.issued_at::date <= effective_to)
    ORDER BY effective_from DESC LIMIT 1);
  IF NOT FOUND OR v_r.currency <> upper(NEW.currency) THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_currency' USING ERRCODE = '22023';
  END IF;
  IF NEW.tax_rate IS DISTINCT FROM v_r.rate THEN
    RAISE EXCEPTION 'saas_invoice:tax_rate_mismatch' USING ERRCODE = '22023';
  END IF;
  IF NOT public.saas_tax_vat_valid_v1(v_j.id, NEW.seller_vat_number)
     OR NOT public.saas_tax_vat_valid_v1(v_j.id, NEW.buyer_vat_number) THEN
    RAISE EXCEPTION 'saas_invoice:invalid_vat' USING ERRCODE = '22023';
  END IF;
  IF v_treatment = 'standard' AND NEW.tax_amount IS DISTINCT FROM round(NEW.subtotal * v_r.rate, 2) THEN
    RAISE EXCEPTION 'saas_invoice:tax_amount_mismatch' USING ERRCODE = '22023';
  ELSIF v_treatment = 'exempt' THEN
    IF NOT v_r.exemption_allowed OR NOT EXISTS (SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'saas_tax_exemption_code' AND lv.value = NEW.tax_exemption_code) OR NEW.tax_amount <> 0 THEN
      RAISE EXCEPTION 'saas_invoice:invalid_exemption' USING ERRCODE = '22023';
    END IF;
  ELSIF v_treatment = 'reverse_charge' THEN
    IF NOT v_r.reverse_charge_allowed OR NULLIF(btrim(NEW.reverse_charge_reason), '') IS NULL
       OR NULLIF(btrim(NEW.buyer_vat_number), '') IS NULL OR NEW.tax_amount <> 0 THEN
      RAISE EXCEPTION 'saas_invoice:invalid_reverse_charge' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status <> 'open' AND (
      NEW.tax_jurisdiction_id, NEW.tax_code, NEW.tax_treatment, NEW.tax_exemption_code,
      NEW.reverse_charge_reason, NEW.tax_rate, NEW.tax_amount, NEW.seller_vat_number, NEW.buyer_vat_number)
    IS DISTINCT FROM (OLD.tax_jurisdiction_id, OLD.tax_code, OLD.tax_treatment, OLD.tax_exemption_code,
      OLD.reverse_charge_reason, OLD.tax_rate, OLD.tax_amount, OLD.seller_vat_number, OLD.buyer_vat_number) THEN
    RAISE EXCEPTION 'saas_invoice:tax_snapshot_fixed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS saas_invoice_tax_guard ON public.saas_invoices;
CREATE TRIGGER saas_invoice_tax_guard BEFORE INSERT OR UPDATE OF tax_jurisdiction_id, tax_code, tax_treatment,
  tax_exemption_code, reverse_charge_reason, tax_rate, tax_amount, seller_vat_number, buyer_vat_number
ON public.saas_invoices FOR EACH ROW EXECUTE FUNCTION public.saas_invoice_tax_guard_v1();

CREATE FUNCTION public.saas_invoice_tax_row_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.id = NEW.invoice_id AND i.organization_id = NEW.organization_id
                 AND i.tax_code = NEW.tax_code AND i.tax_treatment = NEW.treatment AND i.currency = NEW.currency
                 AND i.tax_amount = NEW.tax_amount) THEN
    RAISE EXCEPTION 'saas_invoice:tax_row_mismatch' USING ERRCODE = '22023';
  END IF;
  IF NEW.treatment = 'reverse_charge' AND NULLIF(btrim(NEW.reverse_charge_reason), '') IS NULL THEN
    RAISE EXCEPTION 'saas_invoice:invalid_reverse_charge' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER saas_invoice_tax_row_guard BEFORE INSERT OR UPDATE ON public.saas_invoice_tax_rows
FOR EACH ROW EXECUTE FUNCTION public.saas_invoice_tax_row_guard_v1();

-------------------------------------------------------------------------------
-- 5) Replace issuance and quote paths with row-driven tax resolution.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_issue_invoice_tax_v1(
  p_org UUID, p_plan_version UUID, p_line_kind TEXT, p_amount NUMERIC, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ,
  p_now TIMESTAMPTZ, p_treatment TEXT DEFAULT 'standard', p_exemption_code TEXT DEFAULT NULL,
  p_reverse_charge_reason TEXT DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_policy JSONB := public.resolve_settings('saas_billing_policy', 'global', NULL);
  v_subtotal NUMERIC(14,2) := round(p_amount, 2); v_tax NUMERIC(14,2); v_rate NUMERIC(9,6);
  v_config JSONB; v_plan RECORD; v_profile public.saas_billing_profiles%ROWTYPE;
  v_seq BIGINT; v_id UUID; v_treatment TEXT := lower(btrim(COALESCE(p_treatment, '')));
  v_seller_vat TEXT := NULLIF(btrim(v_policy->'seller'->>'vat_number'), '');
  v_buyer_vat TEXT; v_seller_snapshot JSONB; v_due TIMESTAMPTZ;
BEGIN
  IF v_subtotal IS NULL OR v_subtotal <= 0 THEN RETURN NULL; END IF;
  SELECT p.name_en, p.name_ar, v.currency INTO v_plan FROM public.saas_plan_versions v
    JOIN public.saas_plans p ON p.id = v.plan_id WHERE v.id = p_plan_version;
  IF NOT FOUND THEN RAISE EXCEPTION 'saas_invoice:plan_not_found' USING ERRCODE = 'P0002'; END IF;
  v_config := public.saas_tax_configuration_v1(p_org, v_plan.currency, p_now::date);
  IF v_config IS NULL THEN RAISE EXCEPTION 'saas_invoice:tax_configuration_missing' USING ERRCODE = '22023'; END IF;
  v_rate := (v_config->>'rate')::numeric;
  SELECT * INTO v_profile FROM public.saas_billing_profiles WHERE organization_id = p_org;
  v_buyer_vat := NULLIF(btrim(v_profile.vat_number), '');
  IF NOT public.saas_tax_vat_valid_v1((v_config->>'jurisdiction_id')::uuid, v_seller_vat)
     OR NOT public.saas_tax_vat_valid_v1((v_config->>'jurisdiction_id')::uuid, v_buyer_vat) THEN
    RAISE EXCEPTION 'saas_invoice:invalid_vat' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
                 WHERE ld.category = 'saas_tax_treatment' AND lv.value = v_treatment) THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_treatment' USING ERRCODE = '22023';
  END IF;
  IF v_treatment = 'exempt' THEN
    IF p_exemption_code IS NULL OR NOT (v_config->>'exemption_allowed')::boolean OR NOT EXISTS (
      SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'saas_tax_exemption_code' AND lv.value = p_exemption_code) THEN
      RAISE EXCEPTION 'saas_invoice:invalid_exemption' USING ERRCODE = '22023';
    END IF;
    v_tax := 0;
  ELSIF v_treatment = 'reverse_charge' THEN
    IF NULLIF(btrim(p_reverse_charge_reason), '') IS NULL OR NULLIF(btrim(v_buyer_vat), '') IS NULL
       OR NOT (v_config->>'reverse_charge_allowed')::boolean THEN
      RAISE EXCEPTION 'saas_invoice:invalid_reverse_charge' USING ERRCODE = '22023';
    END IF;
    v_tax := 0;
  ELSE
    v_tax := round(v_subtotal * v_rate, 2);
    p_exemption_code := NULL; p_reverse_charge_reason := NULL;
  END IF;
  -- NULL seller VAT is a valid jurisdictional snapshot. Avoid passing a SQL NULL
  -- replacement to jsonb_set, which would null the required seller document.
  v_seller_snapshot := COALESCE(v_policy->'seller', '{}'::jsonb);
  IF v_seller_vat IS NULL THEN
    v_seller_snapshot := v_seller_snapshot - 'vat_number';
  ELSE
    v_seller_snapshot := jsonb_set(v_seller_snapshot, '{vat_number}', to_jsonb(v_seller_vat), TRUE);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_invoice_number', 0));
  SELECT COALESCE(max(sequence_no), 0) + 1 INTO v_seq FROM public.saas_invoices;
  v_due := p_now + make_interval(days => (v_policy->>'payment_terms_days')::integer);
  INSERT INTO public.saas_invoices (organization_id, sequence_no, invoice_number, plan_version_id, lines, currency,
    subtotal, tax_rate, tax_amount, total, seller, buyer, period_start, period_end, issued_at, due_at,
    tax_jurisdiction_id, tax_code, tax_treatment, tax_exemption_code, reverse_charge_reason,
    seller_vat_number, buyer_vat_number, zatca_status)
  SELECT p_org, v_seq, (v_policy->>'invoice_prefix') || '-' || lpad(v_seq::text, 6, '0'), p_plan_version,
    jsonb_build_array(jsonb_build_object('kind', p_line_kind, 'plan_name_en', v_plan.name_en,
      'plan_name_ar', v_plan.name_ar, 'amount', v_subtotal)), v_plan.currency, v_subtotal, v_rate, v_tax,
    v_subtotal + v_tax, v_seller_snapshot,
    jsonb_strip_nulls(jsonb_build_object('legal_name', COALESCE(v_profile.legal_name, o.name), 'vat_number', v_buyer_vat,
      'address', v_profile.address, 'billing_email', v_profile.billing_email, 'purchase_reference', v_profile.purchase_reference)),
    p_start, p_end, p_now, v_due, (v_config->>'jurisdiction_id')::uuid, v_config->>'tax_code', v_treatment,
    p_exemption_code, NULLIF(left(btrim(p_reverse_charge_reason), 500), ''), v_seller_vat, v_buyer_vat, 'pending'
  FROM public.organizations o WHERE o.id = p_org RETURNING id INTO v_id;
  INSERT INTO public.saas_invoice_tax_rows (invoice_id, organization_id, tax_rate_id, jurisdiction_code, tax_code,
    treatment, rate, taxable_amount, tax_amount, currency, exemption_code, reverse_charge_reason)
  VALUES (v_id, p_org, (v_config->>'tax_rate_id')::uuid, v_config->>'code', v_config->>'tax_code', v_treatment,
    v_rate, v_subtotal, v_tax, v_plan.currency, p_exemption_code, NULLIF(left(btrim(p_reverse_charge_reason), 500), ''));
  PERFORM public.saas_log_event_v1(p_org, 'invoice.issued', p_plan_version,
    jsonb_build_object('invoice_id', v_id, 'kind', p_line_kind, 'total', v_subtotal + v_tax,
      'tax_code', v_config->>'tax_code', 'tax_treatment', v_treatment));
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_issue_invoice_v1(
  p_org UUID, p_plan_version UUID, p_line_kind TEXT, p_amount NUMERIC, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ, p_now TIMESTAMPTZ
) RETURNS UUID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.saas_issue_invoice_tax_v1(p_org, p_plan_version, p_line_kind, p_amount, p_start, p_end, p_now, 'standard', NULL, NULL);
$function$;

CREATE OR REPLACE FUNCTION public.saas_plan_change_quote_v1(p_org UUID, p_plan_version UUID, p_interval TEXT, p_now TIMESTAMPTZ)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE; v_target RECORD; v_price NUMERIC; v_old_price NUMERIC;
  v_config JSONB; v_charge NUMERIC := 0; v_effect TEXT; v_at TIMESTAMPTZ := p_now;
BEGIN
  SELECT v.trial_days, v.currency INTO v_target FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id
  WHERE v.id = p_plan_version AND p.status = 'active' AND p.is_public AND v.published_at IS NOT NULL
    AND v.version = (SELECT max(version) FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL);
  v_price := public.saas_price_v1(p_plan_version, p_interval);
  IF NOT FOUND OR v_price IS NULL THEN RAISE EXCEPTION 'This plan cannot be chosen here' USING ERRCODE = '22023'; END IF;
  v_config := public.saas_tax_configuration_v1(p_org, v_target.currency, p_now::date);
  IF v_config IS NULL THEN RAISE EXCEPTION 'saas_invoice:tax_configuration_missing' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = p_org;
  IF NOT FOUND THEN v_effect := CASE WHEN v_target.trial_days > 0 THEN 'start_trial' ELSE 'start' END; v_charge := CASE WHEN v_target.trial_days > 0 THEN 0 ELSE v_price END;
  ELSIF EXISTS (SELECT 1 FROM public.saas_invoices WHERE organization_id = p_org AND status = 'open' AND due_at < p_now) THEN
    RAISE EXCEPTION 'Pay the late invoices before changing the plan' USING ERRCODE = '55000';
  ELSIF v_sub.status = 'canceled' THEN v_effect := 'start'; v_charge := v_price;
  ELSIF v_sub.plan_version_id = p_plan_version AND v_sub.billing_interval = p_interval THEN RAISE EXCEPTION 'This is already the current plan' USING ERRCODE = '22023';
  ELSIF v_sub.status = 'trialing' THEN v_effect := 'switch_trial';
  ELSE
    v_old_price := COALESCE(v_sub.custom_price, public.saas_price_v1(v_sub.plan_version_id, v_sub.billing_interval));
    IF v_sub.billing_interval = p_interval AND v_price > v_old_price THEN
      v_effect := 'upgrade_now'; v_charge := round((v_price - v_old_price) * GREATEST(extract(epoch FROM v_sub.current_period_end - p_now), 0)::numeric / extract(epoch FROM v_sub.current_period_end - v_sub.current_period_start)::numeric, 2);
    ELSE v_effect := 'at_period_end'; v_at := v_sub.current_period_end; END IF;
  END IF;
  RETURN jsonb_build_object('effect', v_effect, 'effective_at', v_at, 'currency', v_target.currency, 'price', v_price,
    'trial_days', v_target.trial_days, 'charge_now', v_charge, 'tax_now', round(v_charge * (v_config->>'rate')::numeric, 2),
    'total_now', v_charge + round(v_charge * (v_config->>'rate')::numeric, 2), 'tax_configuration', v_config,
    'subscription_version', COALESCE(v_sub.version, 0),
    'over_limits', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', e.key, 'name_en', e.name_en, 'name_ar', e.name_ar,
      'used', use.used, 'limit', use.max)), '[]'::jsonb) FROM public.saas_entitlements e JOIN public.saas_plan_versions v ON v.id = p_plan_version
      CROSS JOIN LATERAL (SELECT public.saas_entitlement_usage_v1(p_org, e.key) AS used,
        CASE WHEN e.kind <> 'feature' THEN (v.entitlements->>e.key)::numeric END AS max) AS use
      WHERE e.is_active AND use.used > use.max));
END;
$function$;

CREATE FUNCTION api.saas_save_tax_configuration_v1(p_config JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id(); v_jurisdiction UUID; v_effective DATE;
  v_code TEXT := lower(btrim(COALESCE(p_config->>'code', ''))); v_currency TEXT := upper(btrim(COALESCE(p_config->>'currency', '')));
  v_tax_code TEXT := lower(btrim(COALESCE(p_config->>'tax_code', 'vat'))); v_pattern TEXT := btrim(COALESCE(p_config->>'vat_number_pattern', ''));
  v_rate NUMERIC;
BEGIN
  BEGIN v_effective := COALESCE(NULLIF(p_config->>'effective_from', '')::date, CURRENT_DATE);
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_configuration' USING ERRCODE = '22023';
  END;
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  IF v_org IS NULL OR upper(btrim(COALESCE(p_config->>'country_code', ''))) !~ '^[A-Z]{2}$' OR v_code = '' OR v_currency !~ '^[A-Z]{3}$' OR v_tax_code = '' OR v_pattern = ''
     OR length(v_pattern) > 200 OR length(v_code) > 50 OR length(v_tax_code) > 50 THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_configuration' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM 'x' ~ v_pattern;
  EXCEPTION WHEN invalid_regular_expression THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_configuration' USING ERRCODE = '22023';
  END;
  v_rate := (p_config->>'rate')::numeric;
  IF v_rate IS NULL OR v_rate < 0 OR v_rate > 1 OR v_effective < CURRENT_DATE THEN
    RAISE EXCEPTION 'saas_invoice:invalid_tax_configuration' USING ERRCODE = '22023';
  END IF;
  UPDATE public.saas_tax_jurisdictions SET is_default = FALSE, updated_at = now()
   WHERE organization_id = v_org AND is_default AND code <> v_code;
  INSERT INTO public.saas_tax_jurisdictions
    (organization_id, code, country_code, currency, name_en, name_ar, vat_number_pattern, is_default)
  VALUES (v_org, v_code, upper(btrim(p_config->>'country_code')), upper(v_currency),
    btrim(COALESCE(p_config->>'name_en', v_code)), btrim(COALESCE(p_config->>'name_ar', v_code)), v_pattern, TRUE)
  ON CONFLICT (organization_id, code) DO UPDATE SET country_code = EXCLUDED.country_code,
    currency = EXCLUDED.currency, name_en = EXCLUDED.name_en, name_ar = EXCLUDED.name_ar,
    vat_number_pattern = EXCLUDED.vat_number_pattern, is_default = TRUE, updated_at = now()
  RETURNING id INTO v_jurisdiction;
  INSERT INTO public.saas_tax_rates
    (jurisdiction_id, tax_code, label_en, label_ar, rate, currency, effective_from, exemption_allowed, reverse_charge_allowed)
  VALUES (v_jurisdiction, v_tax_code, btrim(COALESCE(p_config->>'label_en', v_tax_code)),
    btrim(COALESCE(p_config->>'label_ar', v_tax_code)), v_rate, v_currency, v_effective,
    COALESCE((p_config->>'exemption_allowed')::boolean, FALSE), COALESCE((p_config->>'reverse_charge_allowed')::boolean, FALSE))
  ON CONFLICT (jurisdiction_id, tax_code, effective_from) DO UPDATE SET rate = EXCLUDED.rate,
    label_en = EXCLUDED.label_en, label_ar = EXCLUDED.label_ar,
    exemption_allowed = EXCLUDED.exemption_allowed, reverse_charge_allowed = EXCLUDED.reverse_charge_allowed,
    updated_at = now();
  RETURN jsonb_build_object('ok', TRUE, 'jurisdiction_id', v_jurisdiction, 'code', v_code,
    'currency', v_currency, 'tax_code', v_tax_code, 'rate', v_rate, 'effective_from', v_effective);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RAISE EXCEPTION 'saas_invoice:invalid_tax_configuration' USING ERRCODE = '22023';
END;
$function$;

-------------------------------------------------------------------------------
-- 6) Idempotent ZATCA transitions and safe readback.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_invoice_zatca_transition_v1(
  p_invoice_id UUID, p_action TEXT, p_uuid UUID DEFAULT NULL, p_qr_code TEXT DEFAULT NULL,
  p_xml TEXT DEFAULT NULL, p_reason_code TEXT DEFAULT NULL, p_operation_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_invoice public.saas_invoices%ROWTYPE; v_event public.saas_invoice_zatca_events%ROWTYPE; v_next TEXT; v_key TEXT := NULLIF(btrim(p_operation_key), ''); v_xml XML;
BEGIN
  SELECT * INTO v_invoice FROM public.saas_invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'saas_invoice:zatca_not_found' USING ERRCODE = 'P0002'; END IF;
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_user()
     AND v_invoice.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'saas_invoice:zatca_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_key IS NOT NULL THEN
    SELECT * INTO v_event FROM public.saas_invoice_zatca_events
    WHERE invoice_id = p_invoice_id AND operation_key = v_key;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', TRUE, 'invoice_id', p_invoice_id,
        'zatca_status', v_event.to_status, 'already_processed', TRUE);
    END IF;
  END IF;
  IF p_action = 'prepare' THEN v_next := 'prepared';
  ELSIF p_action = 'submit' THEN v_next := 'submitted';
  ELSIF p_action = 'accept' THEN v_next := 'accepted';
  ELSIF p_action = 'reject' THEN v_next := 'rejected';
  ELSE RAISE EXCEPTION 'saas_invoice:zatca_invalid_action' USING ERRCODE = '22023'; END IF;
  IF v_invoice.zatca_status = v_next THEN
    RETURN jsonb_build_object('ok', TRUE, 'invoice_id', p_invoice_id, 'zatca_status', v_invoice.zatca_status, 'already_processed', TRUE);
  END IF;
  IF NOT ((v_invoice.zatca_status = 'pending' AND v_next = 'prepared') OR
          (v_invoice.zatca_status = 'prepared' AND v_next = 'submitted') OR
          (v_invoice.zatca_status = 'submitted' AND v_next IN ('accepted', 'rejected')) OR
          (v_invoice.zatca_status = 'rejected' AND v_next = 'prepared')) THEN
    RAISE EXCEPTION 'saas_invoice:zatca_invalid_transition' USING ERRCODE = '55000';
  END IF;
  IF v_next = 'prepared' THEN
    IF p_uuid IS NULL OR NULLIF(btrim(p_qr_code), '') IS NULL OR NULLIF(btrim(p_xml), '') IS NULL THEN
      RAISE EXCEPTION 'saas_invoice:zatca_payload_required' USING ERRCODE = '22023';
    END IF;
    IF length(btrim(p_qr_code)) > 4096 OR length(btrim(p_xml)) > 1000000 THEN
      RAISE EXCEPTION 'saas_invoice:zatca_payload_too_large' USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_xml := xmlparse(document btrim(p_xml));
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'saas_invoice:zatca_xml_invalid' USING ERRCODE = '22023';
    END;
    IF COALESCE(array_length(xpath('/*[local-name()="Invoice"]', v_xml), 1), 0) <> 1 THEN
      RAISE EXCEPTION 'saas_invoice:zatca_xml_invalid' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.saas_invoices WHERE zatca_uuid = p_uuid AND id <> p_invoice_id) THEN
      RAISE EXCEPTION 'saas_invoice:zatca_uuid_conflict' USING ERRCODE = '23505';
    END IF;
    UPDATE public.saas_invoices SET zatca_uuid = p_uuid, zatca_qr_code = btrim(p_qr_code),
      zatca_xml = btrim(p_xml), zatca_status = v_next, zatca_error_code = NULL,
      zatca_prepared_at = COALESCE(zatca_prepared_at, now()), zatca_lifecycle_version = zatca_lifecycle_version + 1
    WHERE id = p_invoice_id;
  ELSIF v_next = 'submitted' THEN
    UPDATE public.saas_invoices SET zatca_status = v_next, zatca_submitted_at = COALESCE(zatca_submitted_at, now()),
      zatca_lifecycle_version = zatca_lifecycle_version + 1 WHERE id = p_invoice_id;
  ELSIF v_next = 'accepted' THEN
    UPDATE public.saas_invoices SET zatca_status = v_next, zatca_accepted_at = COALESCE(zatca_accepted_at, now()),
      zatca_error_code = NULL, zatca_lifecycle_version = zatca_lifecycle_version + 1 WHERE id = p_invoice_id;
  ELSE
    UPDATE public.saas_invoices SET zatca_status = v_next, zatca_error_code = NULLIF(left(btrim(p_reason_code), 120), ''),
      zatca_rejected_at = COALESCE(zatca_rejected_at, now()), zatca_lifecycle_version = zatca_lifecycle_version + 1 WHERE id = p_invoice_id;
  END IF;
  INSERT INTO public.saas_invoice_zatca_events (invoice_id, organization_id, from_status, to_status, operation_key, actor_user_id, reason_code)
  VALUES (p_invoice_id, v_invoice.organization_id, v_invoice.zatca_status, v_next, v_key,
    (SELECT id FROM public.users WHERE id = auth.uid()), NULLIF(left(btrim(p_reason_code), 120), ''))
  ON CONFLICT (invoice_id, operation_key) DO NOTHING;
  RETURN jsonb_build_object('ok', TRUE, 'invoice_id', p_invoice_id, 'zatca_status', v_next, 'already_processed', FALSE);
END;
$function$;

CREATE UNIQUE INDEX saas_invoices_zatca_uuid_idx ON public.saas_invoices (zatca_uuid) WHERE zatca_uuid IS NOT NULL;

CREATE OR REPLACE FUNCTION public.saas_invoices_json_v1(p_organization_id UUID, p_status TEXT, p_limit INTEGER)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT COALESCE(jsonb_agg(row_json ORDER BY issued_at DESC, sequence_no DESC), '[]'::jsonb) FROM (
    SELECT i.issued_at, i.sequence_no, jsonb_build_object('id', i.id, 'organization_id', i.organization_id,
      'organization_name', o.name, 'invoice_number', i.invoice_number, 'status', i.status, 'lines', i.lines,
      'currency', i.currency, 'subtotal', i.subtotal, 'tax_rate', i.tax_rate, 'tax_amount', i.tax_amount, 'total', i.total,
      'tax_jurisdiction_code', j.code, 'tax_code', i.tax_code, 'tax_treatment', i.tax_treatment,
      'tax_exemption_code', i.tax_exemption_code, 'reverse_charge_reason', i.reverse_charge_reason,
      'seller_vat_number', i.seller_vat_number, 'buyer_vat_number', i.buyer_vat_number,
      'taxes', COALESCE((SELECT jsonb_agg(jsonb_build_object('code', tr.tax_code, 'treatment', tr.treatment,
        'rate', tr.rate, 'taxable_amount', tr.taxable_amount, 'tax_amount', tr.tax_amount, 'currency', tr.currency,
        'label_en', r.label_en, 'label_ar', r.label_ar, 'exemption_code', tr.exemption_code,
        'reverse_charge_reason', tr.reverse_charge_reason) ORDER BY tr.created_at)
        FROM public.saas_invoice_tax_rows tr LEFT JOIN public.saas_tax_rates r ON r.id = tr.tax_rate_id
        WHERE tr.invoice_id = i.id AND tr.organization_id = i.organization_id), '[]'::jsonb),
      'zatca', jsonb_build_object('status', i.zatca_status, 'uuid', i.zatca_uuid, 'qr_code', i.zatca_qr_code,
        'xml', CASE WHEN i.zatca_status IN ('prepared', 'submitted', 'accepted') THEN i.zatca_xml END,
        'error_code', i.zatca_error_code, 'prepared_at', i.zatca_prepared_at, 'submitted_at', i.zatca_submitted_at,
        'accepted_at', i.zatca_accepted_at, 'rejected_at', i.zatca_rejected_at),
      'seller', i.seller, 'buyer', i.buyer, 'period_start', i.period_start, 'period_end', i.period_end,
      'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at, 'void_reason', i.void_reason,
      'overdue', i.status = 'open' AND i.due_at < now(),
      'payment', (SELECT jsonb_build_object('id', y.id, 'status', y.status, 'kind', y.kind, 'reference', y.reference,
          'reported_at', y.created_at, 'review_note', y.review_note)
        FROM public.saas_payments y WHERE y.invoice_id = i.id ORDER BY y.created_at DESC LIMIT 1)) AS row_json
    FROM public.saas_invoices i JOIN public.organizations o ON o.id = i.organization_id
    LEFT JOIN public.saas_tax_jurisdictions j ON j.id = i.tax_jurisdiction_id
    WHERE (p_organization_id IS NULL OR i.organization_id = p_organization_id) AND (p_status IS NULL OR i.status = p_status)
    ORDER BY i.issued_at DESC, i.sequence_no DESC LIMIT p_limit) AS picked;
$function$;

-- Billing overview keeps the derived tax_rate key for existing clients, but it no longer
-- reads a global rate. Actor names are intentionally omitted from the browser projection.
CREATE OR REPLACE FUNCTION api.saas_billing_overview_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_currency TEXT; v_config JSONB;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
  IF v_org IS NULL OR public.current_user_scope_type() NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'Plan and billing needs an organization' USING ERRCODE = '42501';
  END IF;
  SELECT v.currency INTO v_currency FROM public.saas_subscriptions s JOIN public.saas_plan_versions v ON v.id = s.plan_version_id WHERE s.organization_id = v_org;
  v_config := public.saas_tax_configuration_v1(v_org, COALESCE(v_currency, 'SAR'));
  RETURN public.saas_organization_plan_summary_v1(v_org) || jsonb_build_object(
    'organization_id', v_org, 'plans', (SELECT COALESCE(jsonb_agg(public.saas_plan_version_json_v1(latest.id) ORDER BY p.sort_order, p.plan_key), '[]'::jsonb)
      FROM public.saas_plans p CROSS JOIN LATERAL (SELECT id FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL ORDER BY version DESC LIMIT 1) AS latest
      WHERE p.status = 'active' AND p.is_public), 'invoices', public.saas_invoices_json_v1(v_org, NULL, 200),
    'payment_methods', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'label', label, 'card_last4', card_last4, 'card_expires_on', card_expires_on, 'is_default', is_default) ORDER BY is_default DESC, created_at), '[]'::jsonb) FROM public.saas_payment_methods WHERE organization_id = v_org),
    'profile', (SELECT jsonb_build_object('legal_name', legal_name, 'vat_number', vat_number, 'billing_email', billing_email, 'address', address, 'purchase_reference', purchase_reference) FROM public.saas_billing_profiles WHERE organization_id = v_org),
    'bank_transfer', public.resolve_settings('saas_billing_policy', 'global', NULL)->'bank_transfer', 'tax_configuration', v_config,
    'tax_rate', v_config->'rate', 'events', (SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC), '[]'::jsonb) FROM (
      SELECT e.created_at, jsonb_build_object('id', e.id, 'event_type', e.event_type, 'created_at', e.created_at,
        'actor_user_id', e.actor_user_id, 'plan_name_en', p.name_en, 'plan_name_ar', p.name_ar) AS item
      FROM public.saas_subscription_events e LEFT JOIN public.saas_plan_versions v ON v.id = e.plan_version_id
      LEFT JOIN public.saas_plans p ON p.id = v.plan_id WHERE e.organization_id = v_org ORDER BY e.created_at DESC LIMIT 50) AS recent));
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_billing_run_v1(p_now TIMESTAMPTZ DEFAULT now())
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_sub public.saas_subscriptions%ROWTYPE; v_org UUID; v_plan UUID; v_interval TEXT; v_price NUMERIC; v_anchor TIMESTAMPTZ; v_end TIMESTAMPTZ; v_renewed INTEGER := 0; v_ended INTEGER := 0; v_failed INTEGER := 0;
BEGIN
  FOR v_sub IN SELECT * FROM public.saas_subscriptions WHERE canceled_at IS NULL AND current_period_end <= p_now ORDER BY current_period_end FOR UPDATE SKIP LOCKED LOOP
    BEGIN
      IF v_sub.cancel_at_period_end OR v_sub.status = 'suspended' THEN
        UPDATE public.saas_subscriptions SET status = 'canceled', canceled_at = p_now, cancel_at_period_end = FALSE, scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1 WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.canceled', v_sub.plan_version_id, jsonb_build_object('reason', CASE WHEN v_sub.cancel_at_period_end THEN 'scheduled' ELSE 'unpaid' END)); v_ended := v_ended + 1;
      ELSE
        v_plan := COALESCE(v_sub.scheduled_plan_version_id, v_sub.plan_version_id); v_interval := COALESCE(v_sub.scheduled_interval, v_sub.billing_interval);
        v_price := CASE WHEN v_sub.scheduled_plan_version_id IS NULL AND v_sub.custom_price IS NOT NULL THEN v_sub.custom_price ELSE public.saas_price_v1(v_plan, v_interval) END;
        IF v_price IS NULL THEN RAISE EXCEPTION 'saas_billing:no_price'; END IF;
        v_anchor := CASE WHEN v_interval = v_sub.billing_interval THEN v_sub.period_anchor ELSE v_sub.current_period_end END;
        v_end := public.saas_period_end_v1(v_anchor, v_interval, v_sub.current_period_end);
        UPDATE public.saas_subscriptions SET plan_version_id = v_plan, billing_interval = v_interval, custom_price = CASE WHEN v_sub.scheduled_plan_version_id IS NULL THEN custom_price END, status = CASE WHEN status = 'trialing' THEN 'active' ELSE status END, period_anchor = v_anchor, current_period_start = v_sub.current_period_end, current_period_end = v_end, scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1 WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.renewed', v_plan, jsonb_build_object('interval', v_interval, 'ends_at', v_end, 'plan_changed', v_plan <> v_sub.plan_version_id));
        PERFORM public.saas_issue_invoice_v1(v_sub.organization_id, v_plan, 'subscription', v_price, v_sub.current_period_end, v_end, p_now); v_renewed := v_renewed + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE WARNING 'saas_billing_run_v1 failed: SQLSTATE %', SQLSTATE;
    END;
  END LOOP;
  FOR v_org IN SELECT organization_id FROM public.saas_invoices WHERE status = 'open' AND due_at < p_now GROUP BY organization_id LOOP
    PERFORM public.saas_refresh_standing_v1(v_org, p_now);
  END LOOP;
  RETURN jsonb_build_object('renewed', v_renewed, 'ended', v_ended, 'failed', v_failed);
END;
$function$;

-------------------------------------------------------------------------------
-- 7) Profile VAT validation, contracts and grants.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION api.saas_save_billing_profile_v1(p_profile JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_vat TEXT := NULLIF(left(btrim(p_profile->>'vat_number'), 50), ''); v_currency TEXT; v_jurisdiction UUID;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  SELECT v.currency INTO v_currency FROM public.saas_subscriptions s JOIN public.saas_plan_versions v ON v.id = s.plan_version_id WHERE s.organization_id = v_org;
  SELECT (public.saas_tax_configuration_v1(v_org, COALESCE(v_currency, 'SAR'))->>'jurisdiction_id')::uuid INTO v_jurisdiction;
  IF NOT public.saas_tax_vat_valid_v1(v_jurisdiction, v_vat) THEN RAISE EXCEPTION 'saas_invoice:invalid_vat' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.saas_billing_profiles (organization_id, legal_name, vat_number, billing_email, address, purchase_reference)
  VALUES (v_org, left(btrim(COALESCE(p_profile->>'legal_name', '')), 200), v_vat,
    left(btrim(COALESCE(p_profile->>'billing_email', '')), 254), NULLIF(left(btrim(p_profile->>'address'), 500), ''), NULLIF(left(btrim(p_profile->>'purchase_reference'), 100), ''))
  ON CONFLICT (organization_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, vat_number = EXCLUDED.vat_number, billing_email = EXCLUDED.billing_email, address = EXCLUDED.address, purchase_reference = EXCLUDED.purchase_reference;
  PERFORM public.saas_log_event_v1(v_org, 'billing_details.updated', NULL);
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes) VALUES
  ('public', 'saas_tax_jurisdiction_templates', TRUE, FALSE, TRUE, 'System templates copied into tenant tax jurisdiction rows.'),
  ('public', 'saas_tax_jurisdictions', TRUE, TRUE, TRUE, 'Tenant-scoped tax jurisdictions.'),
  ('public', 'saas_tax_rates', TRUE, TRUE, TRUE, 'Effective tenant-scoped tax rates.'),
  ('public', 'saas_invoice_tax_rows', TRUE, FALSE, TRUE, 'Immutable tax rows captured on SaaS invoices.'),
  ('public', 'saas_invoice_zatca_events', TRUE, FALSE, TRUE, 'Append-only ZATCA lifecycle transitions.')
ON CONFLICT (table_schema, table_name) DO UPDATE SET notes = EXCLUDED.notes, updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

REVOKE ALL ON FUNCTION public.saas_tax_ensure_organization_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_tax_seed_organization_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_tax_vat_valid_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_tax_configuration_v1(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_invoice_tax_guard_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_invoice_tax_row_guard_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_issue_invoice_tax_v1(UUID, UUID, TEXT, NUMERIC, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_tax_configuration_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_save_tax_configuration_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.saas_invoice_zatca_transition_v1(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_invoice_zatca_transition_v1(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

COMMIT;

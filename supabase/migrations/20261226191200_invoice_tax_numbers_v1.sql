-- VAT numbers on the invoices an organization sends its clients.
--   * The seller's number already exists: organization_business_profile.tax_number. Clients had none; they get one.
--   * An invoice copies both numbers when it is issued and keeps them. Invoices issued before this file stay
--     without numbers, because nobody recorded which ones applied then.
--   * How a number is checked is a setting. The server refuses what cannot be a tax number; the usual form of a
--     country is only a hint, because a client may be registered in another country.
-- This is not an e-invoicing integration: nothing is reported to a tax authority.
-- Only columns, functions and one setting are added, so the previous release keeps working.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) How a number is checked.
-------------------------------------------------------------------------------
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting,
  safe_missing_behavior, allowed_scopes, request_capability, console_read_capabilities
) VALUES
  ('tax_number_policy',
   'How a tax number is checked: the pattern every number must match, and the usual form of a number by country.',
   TRUE, TRUE, FALSE, 'return_null', '["global"]'::jsonb, 'settings.write', '{clients.read}')
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.schema_registry (category, version, schema, description, is_active) VALUES
  ('tax_number_policy', 1, $schema${
    "type": "object",
    "properties": {
      "pattern": {"type": "string", "minLength": 1, "maxLength": 200},
      "countries": {
        "type": "object",
        "additionalProperties": {
          "type": "object",
          "properties": {
            "pattern": {"type": "string", "minLength": 1, "maxLength": 200},
            "hint": {
              "type": "object",
              "properties": {"en": {"type": "string"}, "ar": {"type": "string"}},
              "required": ["en", "ar"],
              "additionalProperties": false
            }
          },
          "required": ["pattern", "hint"],
          "additionalProperties": false
        }
      }
    },
    "required": ["pattern", "countries"],
    "additionalProperties": false
  }$schema$::jsonb, 'How a tax number is checked', TRUE)
ON CONFLICT (category, version) DO NOTHING;

SELECT public.upsert_settings_value_v1(
  'tax_number_policy', 'global', NULL, $value${
    "pattern": "^[0-9A-Za-z][0-9A-Za-z ./-]{2,48}[0-9A-Za-z]$",
    "countries": {
      "SA": {
        "pattern": "^3[0-9]{13}3$",
        "hint": {
          "en": "Saudi VAT numbers have 15 digits and start and end with 3.",
          "ar": "الرقم الضريبي السعودي مكوّن من 15 رقمًا، يبدأ بالرقم 3 وينتهي به."
        }
      }
    }
  }$value$::jsonb,
  'migration:20261226191200_invoice_tax_numbers_v1.sql', 1, 'Check tax numbers'
)
WHERE NOT EXISTS (
  SELECT 1 FROM public.settings WHERE category = 'tax_number_policy' AND scope_type = 'global'
);

-- True for an empty number, and for one that matches the general pattern.
CREATE FUNCTION public.tax_number_accepted_v1(p_number TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT NULLIF(btrim(p_number), '') IS NULL OR COALESCE(btrim(p_number) ~ (
    SELECT s.cached_value->>'pattern' FROM public.settings s
     WHERE s.category = 'tax_number_policy' AND s.scope_type = 'global'), length(btrim(p_number)) <= 50);
$function$;
REVOKE ALL ON FUNCTION public.tax_number_accepted_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 2) The numbers. client_tax_number_save_v1 is the only way to write the client's one.
-------------------------------------------------------------------------------
ALTER TABLE public.clients ADD COLUMN tax_number TEXT
  CONSTRAINT clients_tax_number_ck CHECK (tax_number = btrim(tax_number) AND length(tax_number) BETWEEN 1 AND 50);
ALTER TABLE public.billing_invoices
  ADD COLUMN seller_tax_number TEXT,
  ADD COLUMN buyer_tax_number TEXT;
COMMENT ON COLUMN public.clients.tax_number IS 'VAT or tax number of the client; copied to an invoice when it is issued.';
COMMENT ON COLUMN public.billing_invoices.seller_tax_number IS 'Tax number of the organization when the invoice was issued; NULL when none was recorded.';
COMMENT ON COLUMN public.billing_invoices.buyer_tax_number IS 'Tax number of the client when the invoice was issued; NULL when none was recorded.';

-- A number stored before this check may stay while other company details change.
CREATE FUNCTION public.organization_tax_number_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF NOT public.tax_number_accepted_v1(NEW.value->>'tax_number') AND NOT EXISTS (
    SELECT 1 FROM public.settings s
     WHERE s.category = NEW.category AND s.scope_type = NEW.scope_type AND s.scope_id = NEW.scope_id
       AND s.cached_value->>'tax_number' = NEW.value->>'tax_number'
  ) THEN
    RAISE EXCEPTION 'tax_number:invalid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.organization_tax_number_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_organization_tax_number_v1 BEFORE INSERT OR UPDATE OF category, value ON public.settings_versions
  FOR EACH ROW WHEN (NEW.category = 'organization_business_profile')
  EXECUTE FUNCTION public.organization_tax_number_v1();

-------------------------------------------------------------------------------
-- 3) An invoice keeps the numbers it was issued with.
-------------------------------------------------------------------------------
CREATE FUNCTION public.billing_invoice_tax_numbers_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' THEN
    IF NEW.seller_tax_number IS DISTINCT FROM OLD.seller_tax_number
       OR NEW.buyer_tax_number IS DISTINCT FROM OLD.buyer_tax_number THEN
      RAISE EXCEPTION 'billing_invoice:tax_numbers_are_fixed' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;
  -- A draft, or a draft that is cancelled, was never issued.
  IF NEW.status IN ('draft', 'void', 'voided') THEN
    NEW.seller_tax_number := NULL;
    NEW.buyer_tax_number := NULL;
    RETURN NEW;
  END IF;
  NEW.seller_tax_number := (
    SELECT NULLIF(btrim(s.cached_value->>'tax_number'), '') FROM public.settings s
     WHERE s.category = 'organization_business_profile' AND s.scope_type = 'tenant' AND s.scope_id = NEW.organization_id);
  NEW.buyer_tax_number := (SELECT c.tax_number FROM public.clients c WHERE c.id = NEW.client_id);
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.billing_invoice_tax_numbers_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_billing_invoices_tax_numbers_v1
  BEFORE INSERT OR UPDATE OF status, seller_tax_number, buyer_tax_number ON public.billing_invoices
  FOR EACH ROW EXECUTE FUNCTION public.billing_invoice_tax_numbers_v1();

-------------------------------------------------------------------------------
-- 4) The client's number in the Console. The same rights as the client record.
-------------------------------------------------------------------------------
CREATE FUNCTION public.client_tax_number_v1(p_client_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_client public.clients;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_user() OR public.current_user_scope_type() = 'tenant', FALSE) THEN
    RAISE EXCEPTION 'tax_number:not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('clients.read');
  SELECT * INTO v_client FROM public.clients
   WHERE id = p_client_id AND (organization_id = public.current_user_org_id() OR public.is_platform_user());
  IF v_client.id IS NULL THEN
    RAISE EXCEPTION 'tax_number:client_not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('client_id', v_client.id, 'tax_number', v_client.tax_number);
END;
$function$;

CREATE FUNCTION public.client_tax_number_save_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_client_id UUID;
  v_number TEXT := NULLIF(btrim(p_args->>'tax_number'), '');
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_user() OR public.current_user_scope_type() = 'tenant', FALSE) THEN
    RAISE EXCEPTION 'tax_number:not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('clients.write');
  IF NOT COALESCE(p_args ? 'tax_number', FALSE) OR COALESCE(p_args->>'client_id', '') !~* '^[0-9a-f-]{36}$' THEN
    RAISE EXCEPTION 'tax_number:invalid_request' USING ERRCODE = '22023';
  END IF;
  IF NOT public.tax_number_accepted_v1(v_number) THEN
    RAISE EXCEPTION 'tax_number:invalid' USING ERRCODE = '22023';
  END IF;
  v_client_id := (p_args->>'client_id')::uuid;
  SELECT * INTO v_client FROM public.clients
   WHERE id = v_client_id AND (organization_id = public.current_user_org_id() OR public.is_platform_user())
     FOR UPDATE;
  IF v_client.id IS NULL THEN
    RAISE EXCEPTION 'tax_number:client_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_number IS DISTINCT FROM v_client.tax_number THEN
    UPDATE public.clients SET tax_number = v_number WHERE id = v_client.id;
    INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
      decision_outcome, decision_inputs, performed_by_system, correlation_id)
    VALUES (v_client.organization_id, 'clients.update', 'client', v_client.id, 'client_tax_number_save_v1', 'updated',
      jsonb_build_object('tax_number', v_number, 'previous_tax_number', v_client.tax_number,
        'updated_by_user_id', auth.uid()), 'client_tax_number_save_v1', gen_random_uuid());
  END IF;
  RETURN public.client_tax_number_v1(v_client.id);
END;
$function$;

-------------------------------------------------------------------------------
-- 5) The invoice as a document: for staff here, for the client in client_invoice_get_v1.
-------------------------------------------------------------------------------
CREATE FUNCTION public.billing_invoice_document_v1(p_invoice_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_invoice JSONB;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_user() OR public.current_user_scope_type() = 'tenant', FALSE) THEN
    RAISE EXCEPTION 'billing_invoice:not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('billing.read');
  SELECT jsonb_build_object(
           'id', i.id, 'invoice_number', i.invoice_number, 'status', i.status, 'currency', i.currency,
           'issuer_name', org.name, 'client_name', c.name, 'sender_name', sender.name,
           'seller_tax_number', i.seller_tax_number, 'buyer_tax_number', i.buyer_tax_number,
           'subtotal', i.subtotal, 'tax_total', i.tax_total, 'total', i.total,
           'amount_paid', i.amount_paid, 'amount_due', i.amount_due,
           'period_start_at', i.period_start_at, 'period_end_at', i.period_end_at,
           'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at,
           'lines', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                      'description', l.description, 'quantity', l.quantity, 'unit_price', l.unit_price,
                      'amount', l.amount, 'currency', l.currency)
                    ORDER BY l.created_at, l.id)
               FROM public.billing_invoice_lines l
              WHERE l.invoice_id = i.id AND l.organization_id = i.organization_id), '[]'::jsonb))
    INTO v_invoice
    FROM public.billing_invoices i
    JOIN public.organizations org ON org.id = i.organization_id
    JOIN public.clients c ON c.id = i.client_id
    LEFT JOIN public.senders sender ON sender.id = i.sender_id
   WHERE i.id = p_invoice_id
     AND (i.organization_id = public.current_user_org_id() OR public.is_platform_user());
  IF v_invoice IS NULL THEN
    RAISE EXCEPTION 'billing_invoice:not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_invoice;
END;
$function$;

CREATE OR REPLACE FUNCTION public.client_invoice_get_v1(p_invoice_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope RECORD;
  v_invoice JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_invoices');
  SELECT jsonb_build_object(
           'id', i.id, 'invoice_number', i.invoice_number, 'currency', i.currency,
           'state', CASE
             WHEN i.status IN ('void', 'voided') THEN 'void'
             WHEN i.status = 'refunded' THEN 'refunded'
             WHEN i.status = 'paid' THEN 'paid'
             WHEN i.status = 'overdue' OR (i.due_at < now() AND COALESCE(i.amount_due, i.total) > 0) THEN 'overdue'
             ELSE 'due'
           END,
           'issuer_name', org.name, 'client_name', c.name, 'sender_name', sender.name,
           'seller_tax_number', i.seller_tax_number, 'buyer_tax_number', i.buyer_tax_number,
           'subtotal', i.subtotal, 'tax_total', i.tax_total, 'total', i.total,
           'amount_paid', i.amount_paid, 'amount_due', i.amount_due,
           'period_start_at', i.period_start_at, 'period_end_at', i.period_end_at,
           'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at,
           'lines', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                      'description', l.description, 'line_type', l.line_type, 'quantity', l.quantity,
                      'unit_price', l.unit_price, 'amount', l.amount, 'currency', l.currency)
                    ORDER BY l.created_at, l.id)
               FROM public.billing_invoice_lines l
              WHERE l.invoice_id = i.id AND l.organization_id = i.organization_id), '[]'::jsonb))
    INTO v_invoice
    FROM public.billing_invoices i
    JOIN public.organizations org ON org.id = i.organization_id
    JOIN public.clients c ON c.id = i.client_id
    LEFT JOIN public.senders sender ON sender.id = i.sender_id
   WHERE i.id = p_invoice_id
     AND i.organization_id = v_scope.organization_id
     AND i.status <> 'draft'
     AND ((v_scope.sender_id IS NOT NULL AND i.sender_id = v_scope.sender_id)
       OR (v_scope.sender_id IS NULL AND i.client_id = v_scope.client_id));
  -- Missing, draft and someone else's give the same answer.
  IF v_invoice IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invoice_not_found'));
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'invoice', v_invoice);
END;
$function$;

-------------------------------------------------------------------------------
-- 6) Browser entry points.
-------------------------------------------------------------------------------
CREATE FUNCTION api.client_tax_number_v1(p_client_id UUID) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_tax_number_v1(p_client_id) $function$;
CREATE FUNCTION api.client_tax_number_save_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_tax_number_save_v1(p_args) $function$;
CREATE FUNCTION api.billing_invoice_document_v1(p_invoice_id UUID) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.billing_invoice_document_v1(p_invoice_id) $function$;
REVOKE ALL ON FUNCTION public.client_tax_number_v1(UUID), api.client_tax_number_v1(UUID),
  public.client_tax_number_save_v1(JSONB), api.client_tax_number_save_v1(JSONB),
  public.billing_invoice_document_v1(UUID), api.billing_invoice_document_v1(UUID),
  public.client_invoice_get_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_tax_number_v1(UUID), api.client_tax_number_v1(UUID),
  public.client_tax_number_save_v1(JSONB), api.client_tax_number_save_v1(JSONB),
  public.billing_invoice_document_v1(UUID), api.billing_invoice_document_v1(UUID),
  public.client_invoice_get_v1(UUID)
  TO authenticated;

COMMIT;

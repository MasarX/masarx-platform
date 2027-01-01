-- BILL-07: provider-agnostic payment adapters, signed webhook ledger, reconciliation and dunning.
-- Secrets stay in runtime/Vault. Adapter rows carry only the secret reference key and bounded policy.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.saas_payment_adapters (
  provider_key TEXT PRIMARY KEY CHECK (provider_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  adapter_kind TEXT NOT NULL CHECK (adapter_kind ~ '^[a-z][a-z0-9_]{1,63}$'),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  webhook_secret_env TEXT NOT NULL CHECK (webhook_secret_env ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  request_timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (request_timeout_ms BETWEEN 100 AND 60000),
  max_retries SMALLINT NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 0 AND 8),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.saas_payment_adapters IS 'Row-driven payment provider registry. Credentials are resolved from runtime/Vault, never this table.';

CREATE TABLE public.saas_payment_retry_policies (
  provider_key TEXT NOT NULL REFERENCES public.saas_payment_adapters(provider_key) ON DELETE CASCADE,
  attempt_no SMALLINT NOT NULL CHECK (attempt_no BETWEEN 1 AND 8),
  delay_seconds INTEGER NOT NULL CHECK (delay_seconds BETWEEN 60 AND 2592000),
  next_state TEXT NOT NULL,
  grace_seconds INTEGER NOT NULL DEFAULT 1209600 CHECK (grace_seconds BETWEEN 0 AND 7776000),
  PRIMARY KEY (provider_key, attempt_no)
);
COMMENT ON TABLE public.saas_payment_retry_policies IS 'Bounded, row-driven Smart Retry and grace schedule per payment adapter.';

CREATE TABLE public.saas_payment_checkout_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE RESTRICT,
  provider_key TEXT NOT NULL REFERENCES public.saas_payment_adapters(provider_key),
  idempotency_key TEXT NOT NULL CHECK (btrim(idempotency_key) <> '' AND length(idempotency_key) <= 200),
  provider_session_id TEXT NOT NULL UNIQUE CHECK (btrim(provider_session_id) <> ''),
  token_hash TEXT NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending',
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);
CREATE TRIGGER saas_payment_checkout_intent_immutable
  BEFORE UPDATE OF id, organization_id, invoice_id, provider_key, idempotency_key, amount, currency, provider_session_id, token_hash
  ON public.saas_payment_checkout_sessions FOR EACH ROW EXECUTE FUNCTION public.immutable_ledger_block_mutation_trg_v1('Checkout intent');
CREATE INDEX saas_payment_checkout_invoice_idx ON public.saas_payment_checkout_sessions (invoice_id, created_at DESC);
CREATE INDEX saas_payment_checkout_pending_idx ON public.saas_payment_checkout_sessions (status, expires_at) WHERE status = 'pending';

CREATE TABLE public.saas_payment_event_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_key TEXT NOT NULL REFERENCES public.saas_payment_adapters(provider_key),
  event_id TEXT NOT NULL CHECK (btrim(event_id) <> '' AND length(event_id) <= 200),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE SET NULL,
  invoice_id UUID REFERENCES public.saas_invoices(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.-]{2,127}$'),
  payload_hash TEXT NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'received',
  attempt_count SMALLINT NOT NULL DEFAULT 1 CHECK (attempt_count BETWEEN 1 AND 8),
  error_code TEXT CHECK (error_code IS NULL OR error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  UNIQUE (provider_key, event_id)
);
CREATE INDEX saas_payment_event_org_idx ON public.saas_payment_event_ledger (organization_id, received_at DESC);

CREATE TABLE public.saas_payment_reconciliation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_ledger_id UUID NOT NULL UNIQUE REFERENCES public.saas_payment_event_ledger(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE RESTRICT,
  payment_id UUID REFERENCES public.saas_payments(id) ON DELETE SET NULL,
  provider_reference TEXT NOT NULL CHECK (btrim(provider_reference) <> '' AND length(provider_reference) <= 200),
  outcome TEXT NOT NULL,
  expected_amount NUMERIC(14,2) NOT NULL CHECK (expected_amount > 0),
  received_amount NUMERIC(14,2) CHECK (received_amount >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason_code TEXT NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX saas_payment_recon_org_idx ON public.saas_payment_reconciliation (organization_id, created_at DESC);

CREATE TABLE public.saas_payment_dunning (
  invoice_id UUID PRIMARY KEY REFERENCES public.saas_invoices(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  provider_key TEXT NOT NULL REFERENCES public.saas_payment_adapters(provider_key),
  state TEXT NOT NULL DEFAULT 'due',
  attempt_no SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_no BETWEEN 0 AND 8),
  next_attempt_at TIMESTAMPTZ,
  grace_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX saas_payment_dunning_due_idx ON public.saas_payment_dunning (state, next_attempt_at);

CREATE INDEX saas_payment_dunning_grace_idx ON public.saas_payment_dunning (grace_until) WHERE state = 'grace';
CREATE INDEX saas_payment_dunning_org_idx ON public.saas_payment_dunning (organization_id, updated_at DESC);
CREATE INDEX saas_payment_dunning_provider_idx ON public.saas_payment_dunning (provider_key);
CREATE INDEX saas_payment_checkout_provider_idx ON public.saas_payment_checkout_sessions (provider_key);
CREATE INDEX saas_payment_event_invoice_idx ON public.saas_payment_event_ledger (invoice_id);
CREATE INDEX saas_payment_recon_invoice_idx ON public.saas_payment_reconciliation (invoice_id);
CREATE INDEX saas_payment_recon_payment_idx ON public.saas_payment_reconciliation (payment_id);

ALTER TABLE public.saas_payment_adapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_retry_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_event_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_payment_dunning ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_payment_adapters, public.saas_payment_retry_policies,
  public.saas_payment_checkout_sessions, public.saas_payment_event_ledger,
  public.saas_payment_reconciliation, public.saas_payment_dunning
  FROM PUBLIC, anon, authenticated, service_role;

CREATE POLICY internal ON public.saas_payment_adapters AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY internal ON public.saas_payment_retry_policies AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY internal ON public.saas_payment_checkout_sessions AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY internal ON public.saas_payment_event_ledger AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY internal ON public.saas_payment_reconciliation AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY internal ON public.saas_payment_dunning AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes) VALUES
  ('public', 'saas_payment_adapters', true, true, true, 'Payment provider configuration.'),
  ('public', 'saas_payment_retry_policies', true, true, true, 'Payment retry schedule.'),
  ('public', 'saas_payment_checkout_sessions', true, true, false, 'Checkout token hashes.'),
  ('public', 'saas_payment_event_ledger', true, true, false, 'Webhook receipts and payload hashes.'),
  ('public', 'saas_payment_reconciliation', true, false, false, 'Provider references.'),
  ('public', 'saas_payment_dunning', true, true, true, 'Invoice retry state.')
ON CONFLICT (table_schema, table_name) DO UPDATE SET audit_enabled = EXCLUDED.audit_enabled, notes = EXCLUDED.notes;
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable) VALUES
  ('saas_checkout_status', 'Payment checkout status', 'finance', 'tier_1', false),
  ('saas_payment_event_status', 'Payment webhook status', 'finance', 'tier_1', false),
  ('saas_reconciliation_outcome', 'Payment reconciliation outcome', 'finance', 'tier_1', false),
  ('saas_dunning_state', 'Invoice retry state', 'finance', 'tier_1', false);
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
SELECT d.id, v.value, initcap(v.value), v.n * 10, 'active'
FROM (VALUES
  ('saas_checkout_status', ARRAY['pending','succeeded','failed','expired','canceled']),
  ('saas_payment_event_status', ARRAY['received','processed','rejected']),
  ('saas_reconciliation_outcome', ARRAY['matched','mismatch','unmatched','rejected']),
  ('saas_dunning_state', ARRAY['due','retrying','grace','suspended','resolved']),
  ('saas_payment_kind', ARRAY['synthetic'])
) AS c(category, states) JOIN public.lookup_definitions d USING (category)
CROSS JOIN LATERAL unnest(c.states) WITH ORDINALITY AS v(value,n);
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category, allowed_values) VALUES
  ('public','saas_payment_checkout_sessions','status','saas_checkout_status',NULL),
  ('public','saas_payment_event_ledger','status','saas_payment_event_status',NULL),
  ('public','saas_payment_reconciliation','outcome','saas_reconciliation_outcome',NULL),
  ('public','saas_payment_dunning','state','saas_dunning_state',NULL),
  ('public','saas_payment_retry_policies','next_state','saas_dunning_state',ARRAY['retrying','grace']);
SELECT public.apply_lookup_column_contracts('public');

INSERT INTO public.saas_payment_adapters
  (provider_key, name_en, name_ar, adapter_kind, enabled, webhook_secret_env, config)
VALUES
  ('bank_transfer', 'Bank transfer', 'تحويل بنكي', 'manual', TRUE,
    'SAAS_PAYMENT_WEBHOOK_SECRET_BANK_TRANSFER', '{"checkout_url_prefix":"payment://checkout/"}'::jsonb),
  ('synthetic', 'Synthetic test provider', 'مزود اختبار اصطناعي', 'synthetic', TRUE,
    'SAAS_PAYMENT_WEBHOOK_SECRET_SYNTHETIC', '{"checkout_url_prefix":"payment://checkout/"}'::jsonb)
ON CONFLICT (provider_key) DO NOTHING;
INSERT INTO public.saas_payment_retry_policies (provider_key, attempt_no, delay_seconds, next_state, grace_seconds)
VALUES
  ('bank_transfer', 1, 86400, 'grace', 1209600),
  ('synthetic', 1, 3600, 'retrying', 1209600),
  ('synthetic', 2, 21600, 'retrying', 1209600),
  ('synthetic', 3, 86400, 'grace', 1209600)
ON CONFLICT (provider_key, attempt_no) DO NOTHING;

CREATE OR REPLACE FUNCTION public.saas_payment_adapter_config_v1(p_provider TEXT)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object('provider_key', provider_key, 'adapter_kind', adapter_kind,
    'webhook_secret_env', webhook_secret_env, 'request_timeout_ms', request_timeout_ms,
    'max_retries', max_retries, 'config', config)
  FROM public.saas_payment_adapters
  WHERE provider_key = lower(btrim(p_provider)) AND enabled;
$function$;

CREATE OR REPLACE FUNCTION api.saas_payment_checkout_v1(
  p_invoice_id UUID, p_provider TEXT, p_idempotency_key TEXT
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_provider TEXT := lower(btrim(COALESCE(p_provider, '')));
  v_key TEXT := btrim(COALESCE(p_idempotency_key, ''));
  v_adapter public.saas_payment_adapters%ROWTYPE;
  v_invoice public.saas_invoices%ROWTYPE;
  v_existing public.saas_payment_checkout_sessions%ROWTYPE;
  v_token TEXT;
  v_id UUID;
  v_provider_session_id TEXT;
  v_expires TIMESTAMPTZ := now() + interval '30 minutes';
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  IF v_org IS NULL OR v_key = '' OR length(v_key) > 200 OR v_provider = '' THEN
    RAISE EXCEPTION 'payment_request_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_invoice FROM public.saas_invoices
    WHERE id = p_invoice_id AND organization_id = v_org FOR UPDATE;
  SELECT * INTO v_existing FROM public.saas_payment_checkout_sessions
    WHERE organization_id = v_org AND idempotency_key = v_key;
  IF NOT FOUND THEN
    IF v_invoice.status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION 'invoice_not_open' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO v_adapter FROM public.saas_payment_adapters WHERE provider_key = v_provider AND enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'payment_provider_unknown' USING ERRCODE = '22023'; END IF;
    v_token := encode(gen_random_bytes(32), 'hex');
    INSERT INTO public.saas_payment_checkout_sessions
      (organization_id, invoice_id, provider_key, idempotency_key, provider_session_id, token_hash, amount, currency, expires_at)
    VALUES (v_org, v_invoice.id, v_provider, v_key, v_provider || '_' || gen_random_uuid()::text,
      encode(digest(v_token, 'sha256'), 'hex'), v_invoice.total, v_invoice.currency, v_expires)
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING
    RETURNING id, provider_session_id INTO v_id, v_provider_session_id;
    IF FOUND THEN
      RETURN jsonb_build_object('id', v_id, 'provider', v_provider, 'provider_session_id', v_provider_session_id,
        'checkout_token', v_token, 'checkout_url', COALESCE(v_adapter.config->>'checkout_url_prefix', 'payment://checkout/') || v_id::text,
        'status', 'pending', 'expires_at', v_expires);
    END IF;
    -- A concurrent insert may only become visible after ON CONFLICT finishes.
    SELECT * INTO v_existing FROM public.saas_payment_checkout_sessions
      WHERE organization_id = v_org AND idempotency_key = v_key;
  END IF;
  IF NOT FOUND OR (v_existing.provider_key, v_existing.invoice_id, v_existing.amount, v_existing.currency)
    IS DISTINCT FROM (v_provider, v_invoice.id, v_invoice.total, v_invoice.currency) THEN
    RAISE EXCEPTION 'payment_idempotency_conflict' USING ERRCODE = '23505';
  END IF;
  RETURN jsonb_build_object('id', v_existing.id, 'provider', v_existing.provider_key,
    'provider_session_id', v_existing.provider_session_id, 'status', v_existing.status,
    'expires_at', v_existing.expires_at, 'replayed', TRUE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_payment_ingest_webhook_v1(
  p_provider TEXT, p_event_id TEXT, p_payload JSONB
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_provider TEXT := lower(btrim(COALESCE(p_provider, '')));
  v_supplied_event_id TEXT := btrim(COALESCE(p_event_id, ''));
  v_payload_event_id TEXT := btrim(COALESCE(p_payload->>'event_id', ''));
  v_event_id TEXT;
  v_event_type TEXT := lower(btrim(COALESCE(p_payload->>'type', p_payload->>'event_type', '')));
  v_hash TEXT := encode(digest(COALESCE(p_payload, '{}'::jsonb)::text, 'sha256'), 'hex');
  v_ledger public.saas_payment_event_ledger%ROWTYPE;
  v_session public.saas_payment_checkout_sessions%ROWTYPE;
  v_invoice public.saas_invoices%ROWTYPE;
  v_payment_id UUID;
  v_amount NUMERIC(14,2);
  v_currency TEXT := upper(btrim(COALESCE(p_payload->>'currency', '')));
  v_reference TEXT := left(btrim(COALESCE(p_payload->>'provider_reference', p_payload->>'reference', '')), 200);
  v_session_id UUID;
  v_outcome TEXT;
  v_reason TEXT;
  v_reconciliation_id UUID;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.saas_payment_adapters WHERE provider_key = v_provider AND enabled) THEN
    RAISE EXCEPTION 'payment_provider_unknown' USING ERRCODE = '22023';
  END IF;
  IF v_payload_event_id = '' OR length(v_payload_event_id) > 200
    OR (v_supplied_event_id <> '' AND v_supplied_event_id <> v_payload_event_id)
    OR v_event_type = '' THEN
    RAISE EXCEPTION 'payment_event_invalid' USING ERRCODE = '22023';
  END IF;
  v_event_id := v_payload_event_id;
  INSERT INTO public.saas_payment_event_ledger (provider_key, event_id, event_type, payload_hash)
    VALUES (v_provider, v_event_id, v_event_type, v_hash)
    ON CONFLICT (provider_key, event_id) DO NOTHING
    RETURNING * INTO v_ledger;
  IF NOT FOUND THEN
    SELECT * INTO v_ledger FROM public.saas_payment_event_ledger
      WHERE provider_key = v_provider AND event_id = v_event_id FOR UPDATE;
    IF v_ledger.payload_hash <> v_hash THEN
      RETURN jsonb_build_object('accepted', FALSE, 'replayed', FALSE, 'code', 'payment_event_conflict');
    END IF;
    IF v_ledger.status IN ('processed', 'rejected') THEN
      RETURN jsonb_build_object('accepted', v_ledger.status = 'processed', 'replayed', TRUE,
        'code', COALESCE(v_ledger.error_code, 'payment_event_replayed'));
    END IF;
    UPDATE public.saas_payment_event_ledger SET attempt_count = LEAST(attempt_count + 1, 8) WHERE id = v_ledger.id;
  END IF;
  BEGIN v_session_id := NULLIF(p_payload->>'checkout_session_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_session_id := NULL; END;
  SELECT * INTO v_session FROM public.saas_payment_checkout_sessions
    WHERE id = v_session_id AND provider_key = v_provider FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE public.saas_payment_event_ledger SET status = 'rejected', error_code = 'checkout_session_not_found', processed_at = now() WHERE id = v_ledger.id;
    RETURN jsonb_build_object('accepted', FALSE, 'code', 'checkout_session_not_found');
  END IF;
  IF v_session.status IN ('succeeded','expired','canceled') OR v_session.expires_at <= now()
    OR COALESCE(p_payload->>'checkout_token', '') = ''
    OR encode(digest(COALESCE(p_payload->>'checkout_token', ''), 'sha256'), 'hex') <> v_session.token_hash THEN
    UPDATE public.saas_payment_event_ledger SET status = 'rejected', error_code = 'checkout_token_invalid', processed_at = now() WHERE id = v_ledger.id;
    UPDATE public.saas_payment_checkout_sessions SET status = CASE WHEN expires_at <= now() THEN 'expired' ELSE status END,
      last_error_code = 'checkout_token_invalid', updated_at = now() WHERE id = v_session.id AND status = 'pending';
    RETURN jsonb_build_object('accepted', FALSE, 'code', 'checkout_token_invalid');
  END IF;
  SELECT * INTO v_invoice FROM public.saas_invoices WHERE id = v_session.invoice_id AND organization_id = v_session.organization_id FOR UPDATE;
  IF NOT FOUND OR v_invoice.status <> 'open' THEN
    UPDATE public.saas_payment_event_ledger SET status = 'rejected', error_code = 'invoice_not_open', processed_at = now() WHERE id = v_ledger.id;
    RETURN jsonb_build_object('accepted', FALSE, 'code', 'invoice_not_open');
  END IF;
  IF (v_session.amount, v_session.currency) IS DISTINCT FROM (v_invoice.total, v_invoice.currency) THEN
    v_outcome := 'rejected'; v_reason := 'checkout_invoice_changed';
  ELSIF v_currency <> v_invoice.currency OR v_reference = '' THEN
    v_reason := CASE WHEN v_currency <> v_invoice.currency THEN 'payment_currency_mismatch' ELSE 'payment_payload_invalid' END;
    v_outcome := 'rejected';
  ELSE
    BEGIN
      v_amount := round((p_payload->>'amount')::numeric, 2);
      IF v_amount < 0 OR v_amount = 'NaN'::numeric THEN v_amount := NULL; END IF;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN v_amount := NULL; END;
    IF v_amount IS NULL OR v_amount <> v_invoice.total THEN v_outcome := 'mismatch'; v_reason := 'payment_amount_mismatch';
    ELSIF v_event_type = 'payment.failed' THEN v_outcome := 'unmatched'; v_reason := 'payment_failed';
    ELSIF v_event_type IN ('payment.succeeded', 'payment_success', 'payment.confirmed') THEN v_outcome := 'matched'; v_reason := 'payment_reconciled';
    ELSE v_outcome := 'unmatched'; v_reason := 'payment_event_unhandled'; END IF;
  END IF;
  INSERT INTO public.saas_payment_reconciliation
    (event_ledger_id, organization_id, invoice_id, provider_reference, outcome, expected_amount, received_amount, currency, reason_code)
  VALUES (v_ledger.id, v_session.organization_id, v_session.invoice_id, COALESCE(NULLIF(v_reference, ''), v_event_id), v_outcome,
    v_session.amount, v_amount, v_session.currency, v_reason)
  RETURNING id INTO v_reconciliation_id;
  IF v_outcome = 'matched' THEN
    -- A manual bank-transfer report leaves one unreviewed row protected by
    -- saas_payments_one_waiting_idx. Promote it in place so webhook success
    -- remains atomic instead of colliding with that pending report.
    SELECT id INTO v_payment_id
    FROM public.saas_payments
    WHERE invoice_id = v_invoice.id AND status = 'reported' AND reviewed_at IS NULL
      AND organization_id = v_invoice.organization_id
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;
    IF FOUND THEN
      UPDATE public.saas_payments
      SET kind = v_provider, status = 'confirmed', amount = v_amount, currency = v_currency,
        reference = v_reference, reviewed_at = now(), updated_at = now()
      WHERE id = v_payment_id;
    ELSE
      INSERT INTO public.saas_payments (invoice_id, organization_id, kind, status, amount, currency, reference, reviewed_at)
        VALUES (v_invoice.id, v_session.organization_id, v_provider, 'confirmed', v_amount, v_currency, v_reference, now())
        RETURNING id INTO v_payment_id;
    END IF;
    UPDATE public.saas_payment_reconciliation
      SET payment_id = v_payment_id
      WHERE id = v_reconciliation_id;
    UPDATE public.saas_invoices SET status = 'paid', paid_at = now(), updated_at = now() WHERE id = v_invoice.id;
    UPDATE public.saas_payment_checkout_sessions SET status = 'succeeded', last_error_code = NULL, consumed_at = now(), updated_at = now() WHERE id = v_session.id;
    INSERT INTO public.saas_payment_dunning (invoice_id, organization_id, provider_key, state, updated_at)
      VALUES (v_invoice.id, v_session.organization_id, v_provider, 'resolved', now())
      ON CONFLICT (invoice_id) DO UPDATE SET state = 'resolved', next_attempt_at = NULL, grace_until = NULL, last_error_code = NULL;
    PERFORM public.saas_refresh_standing_v1(v_invoice.organization_id, now());
  ELSIF v_reason = 'payment_failed' THEN
    UPDATE public.saas_payment_checkout_sessions SET status = 'failed', last_error_code = v_reason, updated_at = now() WHERE id = v_session.id;
    INSERT INTO public.saas_payment_dunning (invoice_id, organization_id, provider_key, state, attempt_no, last_error_code, updated_at)
      VALUES (v_invoice.id, v_session.organization_id, v_provider, 'due', 0, v_reason, now())
      ON CONFLICT (invoice_id) DO NOTHING;
  END IF;
  UPDATE public.saas_payment_event_ledger SET status = CASE WHEN v_outcome = 'matched' THEN 'processed' ELSE 'rejected' END,
    organization_id = v_session.organization_id, invoice_id = v_invoice.id, error_code = CASE WHEN v_outcome = 'matched' THEN NULL ELSE v_reason END,
    processed_at = now() WHERE id = v_ledger.id;
  RETURN jsonb_build_object('accepted', v_outcome = 'matched', 'code', v_reason, 'replayed', FALSE, 'payment_id', v_payment_id);
END;
$function$;

-- Only executable steps defer ordinary invoice grace. Standing and the worker
-- must agree even if a provider is disabled or its schedule changes mid-retry.
CREATE VIEW public.saas_payment_retry_steps_v1 WITH (security_invoker = true) AS
SELECT p.provider_key, p.attempt_no, p.delay_seconds, p.grace_seconds,
  CASE WHEN p.attempt_no = a.max_retries THEN 'grace' ELSE p.next_state END AS next_state
FROM public.saas_payment_retry_policies p JOIN public.saas_payment_adapters a USING (provider_key)
WHERE a.enabled AND p.attempt_no <= a.max_retries;
REVOKE ALL ON public.saas_payment_retry_steps_v1 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.saas_refresh_standing_v1(p_org UUID, p_now TIMESTAMPTZ)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_grace INTEGER := (public.resolve_settings('saas_billing_policy', 'global', NULL)->>'grace_days')::integer;
  v_next TEXT;
BEGIN
  UPDATE public.saas_payment_dunning d SET state = 'resolved', next_attempt_at = NULL, grace_until = NULL, last_error_code = NULL
    FROM public.saas_invoices i WHERE i.id = d.invoice_id AND i.organization_id = p_org AND d.organization_id = p_org
      AND i.status <> 'open' AND d.state <> 'resolved';
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = p_org FOR UPDATE;
  IF NOT FOUND OR v_sub.status IN ('trialing', 'canceled') THEN RETURN; END IF;
  SELECT CASE WHEN bool_or(d.state = 'suspended' OR CASE
      WHEN d.grace_until IS NOT NULL THEN d.grace_until <= p_now
      WHEN p.attempt_no IS NULL THEN i.due_at + make_interval(days => v_grace) < p_now
      ELSE false END) THEN 'suspended'
    WHEN count(*) > 0 THEN 'past_due' ELSE 'active' END INTO v_next
  FROM public.saas_invoices i LEFT JOIN public.saas_payment_dunning d
    ON d.invoice_id = i.id AND d.organization_id = i.organization_id
  LEFT JOIN public.saas_payment_retry_steps_v1 p ON d.state IN ('due','retrying')
    AND p.provider_key = d.provider_key AND p.attempt_no = d.attempt_no + 1
  WHERE i.organization_id = p_org AND i.status = 'open' AND i.due_at < p_now;
  IF v_next <> v_sub.status THEN
    UPDATE public.saas_subscriptions SET status = v_next, version = version + 1 WHERE organization_id = p_org;
    PERFORM public.saas_log_event_v1(p_org, 'subscription.' || v_next, v_sub.plan_version_id, jsonb_build_object('from', v_sub.status));
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_payment_dunning_tick_v1(p_now TIMESTAMPTZ DEFAULT now())
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_count INTEGER;
  v_orgs UUID[];
  v_org UUID;
  v_grace INTEGER := (public.resolve_settings('saas_billing_policy', 'global', NULL)->>'grace_days')::integer;
BEGIN
  WITH due AS (
    SELECT d.invoice_id, p.attempt_no, p.delay_seconds, p.grace_seconds, p.next_state
    FROM public.saas_payment_dunning d
    JOIN public.saas_invoices i ON i.id = d.invoice_id AND i.organization_id = d.organization_id
    LEFT JOIN public.saas_payment_retry_steps_v1 p ON d.state IN ('due','retrying') AND d.grace_until IS NULL
      AND p.provider_key = d.provider_key AND p.attempt_no = d.attempt_no + 1
    WHERE i.status = 'open' AND i.due_at <= p_now AND d.state IN ('due','retrying','grace')
      AND CASE WHEN d.grace_until IS NOT NULL THEN d.grace_until <= p_now
               WHEN p.attempt_no IS NULL THEN i.due_at + make_interval(days => v_grace) < p_now
               ELSE COALESCE(d.next_attempt_at, i.due_at) <= p_now END
    FOR UPDATE OF i, d SKIP LOCKED
  ), changed AS (
    UPDATE public.saas_payment_dunning d
    SET attempt_no = COALESCE(p.attempt_no, d.attempt_no),
        state = CASE WHEN p.next_state = 'grace' AND p.grace_seconds = 0 THEN 'suspended' ELSE COALESCE(p.next_state, 'suspended') END,
        next_attempt_at = CASE WHEN p.next_state = 'retrying' THEN p_now + make_interval(secs => p.delay_seconds) END,
        grace_until = CASE WHEN p.next_state = 'grace' THEN p_now + make_interval(secs => p.grace_seconds) ELSE d.grace_until END
    FROM due p WHERE p.invoice_id = d.invoice_id
    RETURNING d.organization_id, d.state
  )
  SELECT count(*), array_agg(DISTINCT organization_id) FILTER (WHERE state = 'suspended') INTO v_count, v_orgs FROM changed;
  FOREACH v_org IN ARRAY COALESCE(v_orgs, '{}'::uuid[]) LOOP
    PERFORM public.saas_refresh_standing_v1(v_org, p_now);
  END LOOP;
  RETURN v_count;
END;
$function$;

SELECT cron.schedule('saas_payment_dunning_hourly', '6 * * * *', 'SELECT public.saas_payment_dunning_tick_v1()');

REVOKE ALL ON FUNCTION public.saas_refresh_standing_v1(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_payment_adapter_config_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_payment_ingest_webhook_v1(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_payment_dunning_tick_v1(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_payment_adapter_config_v1(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_payment_ingest_webhook_v1(TEXT, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_payment_dunning_tick_v1(TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_payment_checkout_v1(UUID, TEXT, TEXT) TO authenticated;

COMMIT;

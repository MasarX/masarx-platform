-- Billing engine and the calls behind "Plan and billing" and "Plans and subscriptions".
-- Payments are bank transfers confirmed by platform staff. A card provider would add card rows to
-- saas_payment_methods and confirmed rows to saas_payments; nothing here depends on which one.
BEGIN;
SET LOCAL lock_timeout = '10s';

-------------------------------------------------------------------------------
-- 1) Internal helpers. No role may call them.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_log_event_v1(p_org UUID, p_type TEXT, p_plan_version UUID, p_payload JSONB DEFAULT '{}'::jsonb)
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  INSERT INTO public.saas_subscription_events (organization_id, event_type, plan_version_id, actor_user_id, payload)
  VALUES (p_org, p_type, p_plan_version, (SELECT id FROM public.users WHERE id = auth.uid()), COALESCE(p_payload, '{}'::jsonb));
$function$;

CREATE FUNCTION public.saas_price_v1(p_plan_version UUID, p_interval TEXT)
RETURNS NUMERIC LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT CASE p_interval WHEN 'year' THEN price_year WHEN 'month' THEN price_month END
  FROM public.saas_plan_versions WHERE id = p_plan_version;
$function$;

-- The end of the period holding p_from. Counting from the anchor keeps a 31st from drifting to the 28th.
CREATE FUNCTION public.saas_period_end_v1(p_anchor TIMESTAMPTZ, p_interval TEXT, p_from TIMESTAMPTZ)
RETURNS TIMESTAMPTZ LANGUAGE plpgsql STABLE SET search_path TO public, pg_temp AS $function$
DECLARE
  v_step INTERVAL := CASE p_interval WHEN 'year' THEN interval '1 year' ELSE interval '1 month' END;
  v_n INTEGER := 1;
BEGIN
  WHILE p_anchor + v_step * v_n <= p_from LOOP v_n := v_n + 1; END LOOP;
  RETURN p_anchor + v_step * v_n;
END;
$function$;

CREATE FUNCTION public.saas_issue_invoice_v1(
  p_org UUID, p_plan_version UUID, p_line_kind TEXT, p_amount NUMERIC, p_start TIMESTAMPTZ, p_end TIMESTAMPTZ, p_now TIMESTAMPTZ
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_policy JSONB := public.resolve_settings('saas_billing_policy', 'global', NULL);
  v_subtotal NUMERIC(14,2) := round(p_amount, 2);
  v_rate NUMERIC(6,4) := (v_policy->>'tax_rate')::numeric;
  v_tax NUMERIC(14,2);
  v_seq BIGINT;
  v_plan RECORD;
  v_id UUID;
BEGIN
  IF v_subtotal IS NULL OR v_subtotal <= 0 THEN RETURN NULL; END IF;
  v_tax := round(v_subtotal * v_rate, 2);
  SELECT p.name_en, p.name_ar, v.currency INTO v_plan
  FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id WHERE v.id = p_plan_version;
  -- Invoice numbers have no gaps, so issuing takes turns.
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_invoice_number', 0));
  SELECT COALESCE(max(sequence_no), 0) + 1 INTO v_seq FROM public.saas_invoices;
  INSERT INTO public.saas_invoices (organization_id, sequence_no, invoice_number, plan_version_id, lines, currency,
    subtotal, tax_rate, tax_amount, total, seller, buyer, period_start, period_end, issued_at, due_at)
  SELECT p_org, v_seq, (v_policy->>'invoice_prefix') || '-' || lpad(v_seq::text, 6, '0'), p_plan_version,
    jsonb_build_array(jsonb_build_object('kind', p_line_kind, 'plan_name_en', v_plan.name_en,
      'plan_name_ar', v_plan.name_ar, 'amount', v_subtotal)),
    v_plan.currency, v_subtotal, v_rate, v_tax, v_subtotal + v_tax, v_policy->'seller',
    jsonb_strip_nulls(jsonb_build_object('legal_name', COALESCE(b.legal_name, o.name), 'vat_number', b.vat_number,
      'address', b.address, 'billing_email', b.billing_email, 'purchase_reference', b.purchase_reference)),
    p_start, p_end, p_now, p_now + make_interval(days => (v_policy->>'payment_terms_days')::integer)
  FROM public.organizations o LEFT JOIN public.saas_billing_profiles b ON b.organization_id = o.id
  WHERE o.id = p_org
  RETURNING id INTO v_id;
  PERFORM public.saas_log_event_v1(p_org, 'invoice.issued', p_plan_version,
    jsonb_build_object('invoice_id', v_id, 'kind', p_line_kind, 'total', v_subtotal + v_tax));
  RETURN v_id;
END;
$function$;

-- Starts a subscription, or replaces the current one with a new period from p_now.
CREATE FUNCTION public.saas_start_subscription_v1(
  p_org UUID, p_plan_version UUID, p_interval TEXT, p_custom_price NUMERIC, p_trial_days INTEGER,
  p_invoice BOOLEAN, p_now TIMESTAMPTZ
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_trial BOOLEAN := COALESCE(p_trial_days, 0) > 0;
  v_anchor TIMESTAMPTZ := CASE WHEN v_trial THEN p_now + make_interval(days => p_trial_days) ELSE p_now END;
  v_end TIMESTAMPTZ := CASE WHEN v_trial THEN v_anchor ELSE public.saas_period_end_v1(p_now, p_interval, p_now) END;
BEGIN
  INSERT INTO public.saas_subscriptions AS s (organization_id, plan_version_id, status, billing_interval, custom_price,
    period_anchor, current_period_start, current_period_end)
  VALUES (p_org, p_plan_version, CASE WHEN v_trial THEN 'trialing' ELSE 'active' END, p_interval, p_custom_price,
    v_anchor, p_now, v_end)
  ON CONFLICT (organization_id) DO UPDATE SET plan_version_id = EXCLUDED.plan_version_id, status = EXCLUDED.status,
    billing_interval = EXCLUDED.billing_interval, custom_price = EXCLUDED.custom_price,
    period_anchor = EXCLUDED.period_anchor, current_period_start = EXCLUDED.current_period_start,
    current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = FALSE, cancel_reason = NULL,
    canceled_at = NULL, scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = s.version + 1;
  PERFORM public.saas_log_event_v1(p_org, CASE WHEN v_trial THEN 'trial.started' ELSE 'subscription.started' END,
    p_plan_version, jsonb_build_object('interval', p_interval, 'custom_price', p_custom_price, 'ends_at', v_end));
  IF p_invoice AND NOT v_trial THEN
    PERFORM public.saas_issue_invoice_v1(p_org, p_plan_version, 'subscription',
      COALESCE(p_custom_price, public.saas_price_v1(p_plan_version, p_interval)), p_now, v_end, p_now);
  END IF;
END;
$function$;

-- Late invoices move a subscription to past_due, then to suspended after the grace period. Paying moves it back.
CREATE FUNCTION public.saas_refresh_standing_v1(p_org UUID, p_now TIMESTAMPTZ)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_due TIMESTAMPTZ;
  v_grace INTEGER := (public.resolve_settings('saas_billing_policy', 'global', NULL)->>'grace_days')::integer;
  v_next TEXT;
BEGIN
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = p_org FOR UPDATE;
  IF NOT FOUND OR v_sub.status IN ('trialing', 'canceled') THEN RETURN; END IF;
  SELECT min(due_at) INTO v_due FROM public.saas_invoices WHERE organization_id = p_org AND status = 'open';
  v_next := CASE WHEN v_due IS NULL OR v_due >= p_now THEN 'active'
                 WHEN v_due + make_interval(days => v_grace) >= p_now THEN 'past_due' ELSE 'suspended' END;
  IF v_next <> v_sub.status THEN
    UPDATE public.saas_subscriptions SET status = v_next, version = version + 1 WHERE organization_id = p_org;
    PERFORM public.saas_log_event_v1(p_org, 'subscription.' || v_next, v_sub.plan_version_id,
      jsonb_build_object('from', v_sub.status));
  END IF;
END;
$function$;

-- Hourly: end or renew finished periods, then update standing. One organization's error never stops the rest.
CREATE FUNCTION public.saas_billing_run_v1(p_now TIMESTAMPTZ DEFAULT now())
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_org UUID;
  v_plan UUID;
  v_interval TEXT;
  v_price NUMERIC;
  v_anchor TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_renewed INTEGER := 0;
  v_ended INTEGER := 0;
  v_failed INTEGER := 0;
BEGIN
  FOR v_sub IN SELECT * FROM public.saas_subscriptions
    WHERE canceled_at IS NULL AND current_period_end <= p_now ORDER BY current_period_end FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      IF v_sub.cancel_at_period_end OR v_sub.status = 'suspended' THEN
        UPDATE public.saas_subscriptions SET status = 'canceled', canceled_at = p_now, cancel_at_period_end = FALSE,
          scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1
        WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.canceled', v_sub.plan_version_id,
          jsonb_build_object('reason', CASE WHEN v_sub.cancel_at_period_end THEN v_sub.cancel_reason ELSE 'unpaid' END));
        v_ended := v_ended + 1;
      ELSE
        v_plan := COALESCE(v_sub.scheduled_plan_version_id, v_sub.plan_version_id);
        v_interval := COALESCE(v_sub.scheduled_interval, v_sub.billing_interval);
        v_price := CASE WHEN v_sub.scheduled_plan_version_id IS NULL AND v_sub.custom_price IS NOT NULL
          THEN v_sub.custom_price ELSE public.saas_price_v1(v_plan, v_interval) END;
        IF v_price IS NULL THEN
          RAISE EXCEPTION 'No price for this plan and interval';
        END IF;
        v_anchor := CASE WHEN v_interval = v_sub.billing_interval THEN v_sub.period_anchor ELSE v_sub.current_period_end END;
        v_end := public.saas_period_end_v1(v_anchor, v_interval, v_sub.current_period_end);
        UPDATE public.saas_subscriptions SET plan_version_id = v_plan, billing_interval = v_interval,
          custom_price = CASE WHEN v_sub.scheduled_plan_version_id IS NULL THEN custom_price END,
          status = CASE WHEN status = 'trialing' THEN 'active' ELSE status END, period_anchor = v_anchor,
          current_period_start = v_sub.current_period_end, current_period_end = v_end,
          scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1
        WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.renewed', v_plan,
          jsonb_build_object('interval', v_interval, 'ends_at', v_end, 'plan_changed', v_plan <> v_sub.plan_version_id));
        PERFORM public.saas_issue_invoice_v1(v_sub.organization_id, v_plan, 'subscription', v_price,
          v_sub.current_period_end, v_end, p_now);
        v_renewed := v_renewed + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE WARNING 'saas_billing_run_v1: % failed: %', v_sub.organization_id, SQLERRM;
    END;
  END LOOP;

  FOR v_org IN SELECT organization_id FROM public.saas_invoices WHERE status = 'open' AND due_at < p_now
    GROUP BY organization_id
  LOOP
    PERFORM public.saas_refresh_standing_v1(v_org, p_now);
  END LOOP;
  RETURN jsonb_build_object('renewed', v_renewed, 'ended', v_ended, 'failed', v_failed);
END;
$function$;

CREATE FUNCTION public.saas_new_organization_plan_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_version RECORD;
BEGIN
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
CREATE TRIGGER saas_new_organization_plan AFTER INSERT ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.saas_new_organization_plan_v1();

CREATE FUNCTION public.saas_plan_version_json_v1(p_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object('plan_version_id', v.id, 'plan_id', p.id, 'plan_key', p.plan_key, 'version', v.version,
    'name_en', p.name_en, 'name_ar', p.name_ar, 'description_en', p.description_en, 'description_ar', p.description_ar,
    'currency', v.currency, 'price_month', v.price_month, 'price_year', v.price_year, 'trial_days', v.trial_days,
    'entitlements', v.entitlements)
  FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id WHERE v.id = p_id;
$function$;

-- Plan and use of one organization, for database code that already checked the caller.
CREATE FUNCTION public.saas_organization_plan_summary_v1(p_organization_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object(
    'subscription', (
      SELECT jsonb_build_object('status', s.status, 'billing_interval', s.billing_interval, 'custom_price', s.custom_price,
        'price', COALESCE(s.custom_price, public.saas_price_v1(s.plan_version_id, s.billing_interval)),
        'current_period_start', s.current_period_start, 'current_period_end', s.current_period_end,
        'cancel_at_period_end', s.cancel_at_period_end, 'canceled_at', s.canceled_at, 'version', s.version,
        'plan', public.saas_plan_version_json_v1(s.plan_version_id),
        'scheduled_plan', public.saas_plan_version_json_v1(s.scheduled_plan_version_id),
        'scheduled_interval', s.scheduled_interval)
      FROM public.saas_subscriptions s WHERE s.organization_id = p_organization_id),
    'usage', (
      SELECT COALESCE(jsonb_agg(public.check_plan_entitlement_v1(p_organization_id, e.key, 0)
        || jsonb_build_object('name_en', e.name_en, 'name_ar', e.name_ar,
             'used', public.saas_entitlement_usage_v1(p_organization_id, e.key)) ORDER BY e.sort_order, e.key), '[]'::jsonb)
      FROM public.saas_entitlements e WHERE e.is_active));
$function$;

CREATE FUNCTION public.saas_invoices_json_v1(p_organization_id UUID, p_status TEXT, p_limit INTEGER)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT COALESCE(jsonb_agg(row_json ORDER BY issued_at DESC, sequence_no DESC), '[]'::jsonb) FROM (
    SELECT i.issued_at, i.sequence_no, jsonb_build_object('id', i.id, 'organization_id', i.organization_id,
      'organization_name', o.name, 'invoice_number', i.invoice_number, 'status', i.status, 'lines', i.lines,
      'currency', i.currency, 'subtotal', i.subtotal, 'tax_rate', i.tax_rate, 'tax_amount', i.tax_amount,
      'total', i.total, 'seller', i.seller, 'buyer', i.buyer, 'period_start', i.period_start, 'period_end', i.period_end,
      'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at, 'void_reason', i.void_reason,
      'overdue', i.status = 'open' AND i.due_at < now(),
      'payment', (SELECT jsonb_build_object('id', y.id, 'status', y.status, 'kind', y.kind, 'reference', y.reference,
          'reported_at', y.created_at, 'review_note', y.review_note)
        FROM public.saas_payments y WHERE y.invoice_id = i.id ORDER BY y.created_at DESC LIMIT 1)) AS row_json
    FROM public.saas_invoices i JOIN public.organizations o ON o.id = i.organization_id
    WHERE (p_organization_id IS NULL OR i.organization_id = p_organization_id) AND (p_status IS NULL OR i.status = p_status)
    ORDER BY i.issued_at DESC, i.sequence_no DESC LIMIT p_limit) AS picked;
$function$;

-------------------------------------------------------------------------------
-- 2) "Plan and billing": an organization manages itself. Tenant scope is the caller's own organization.
-------------------------------------------------------------------------------
CREATE FUNCTION api.saas_billing_overview_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
  IF v_org IS NULL OR public.current_user_scope_type() NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'Plan and billing needs an organization' USING ERRCODE = '42501';
  END IF;
  RETURN public.saas_organization_plan_summary_v1(v_org) || jsonb_build_object(
    'organization_id', v_org,
    'plans', (SELECT COALESCE(jsonb_agg(public.saas_plan_version_json_v1(latest.id) ORDER BY p.sort_order, p.plan_key), '[]'::jsonb)
      FROM public.saas_plans p CROSS JOIN LATERAL (
        SELECT id FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL
        ORDER BY version DESC LIMIT 1) AS latest
      WHERE p.status = 'active' AND p.is_public),
    'invoices', public.saas_invoices_json_v1(v_org, NULL, 200),
    'payment_methods', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'label', label,
        'card_last4', card_last4, 'card_expires_on', card_expires_on, 'is_default', is_default) ORDER BY is_default DESC, created_at), '[]'::jsonb)
      FROM public.saas_payment_methods WHERE organization_id = v_org),
    'profile', (SELECT jsonb_build_object('legal_name', legal_name, 'vat_number', vat_number, 'billing_email', billing_email,
        'address', address, 'purchase_reference', purchase_reference)
      FROM public.saas_billing_profiles WHERE organization_id = v_org),
    'bank_transfer', public.resolve_settings('saas_billing_policy', 'global', NULL)->'bank_transfer',
    'tax_rate', public.resolve_settings('saas_billing_policy', 'global', NULL)->'tax_rate',
    'events', (SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC), '[]'::jsonb) FROM (
        SELECT e.created_at, jsonb_build_object('id', e.id, 'event_type', e.event_type, 'created_at', e.created_at,
          'actor_name', u.full_name, 'plan_name_en', p.name_en, 'plan_name_ar', p.name_ar) AS item
        FROM public.saas_subscription_events e
        LEFT JOIN public.users u ON u.id = e.actor_user_id
        LEFT JOIN public.saas_plan_versions v ON v.id = e.plan_version_id
        LEFT JOIN public.saas_plans p ON p.id = v.plan_id
        WHERE e.organization_id = v_org ORDER BY e.created_at DESC LIMIT 50) AS recent));
END;
$function$;

-- What a plan change would do. The page shows it before the person confirms, and the change repeats it.
CREATE FUNCTION public.saas_plan_change_quote_v1(p_org UUID, p_plan_version UUID, p_interval TEXT, p_now TIMESTAMPTZ)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_target RECORD;
  v_price NUMERIC := public.saas_price_v1(p_plan_version, p_interval);
  v_old_price NUMERIC;
  v_tax NUMERIC := (public.resolve_settings('saas_billing_policy', 'global', NULL)->>'tax_rate')::numeric;
  v_charge NUMERIC := 0;
  v_effect TEXT;
  v_at TIMESTAMPTZ := p_now;
BEGIN
  SELECT v.trial_days, v.currency INTO v_target
  FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id
  WHERE v.id = p_plan_version AND p.status = 'active' AND p.is_public AND v.published_at IS NOT NULL
    AND v.version = (SELECT max(version) FROM public.saas_plan_versions WHERE plan_id = p.id AND published_at IS NOT NULL);
  IF NOT FOUND OR v_price IS NULL THEN
    RAISE EXCEPTION 'This plan cannot be chosen here' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = p_org;
  IF NOT FOUND THEN
    v_effect := CASE WHEN v_target.trial_days > 0 THEN 'start_trial' ELSE 'start' END;
    v_charge := CASE WHEN v_target.trial_days > 0 THEN 0 ELSE v_price END;
  ELSIF EXISTS (SELECT 1 FROM public.saas_invoices WHERE organization_id = p_org AND status = 'open' AND due_at < p_now) THEN
    RAISE EXCEPTION 'Pay the late invoices before changing the plan' USING ERRCODE = '55000';
  ELSIF v_sub.status = 'canceled' THEN
    v_effect := 'start';
    v_charge := v_price;
  ELSIF v_sub.plan_version_id = p_plan_version AND v_sub.billing_interval = p_interval THEN
    RAISE EXCEPTION 'This is already the current plan' USING ERRCODE = '22023';
  ELSIF v_sub.status = 'trialing' THEN
    v_effect := 'switch_trial';
  ELSE
    v_old_price := COALESCE(v_sub.custom_price, public.saas_price_v1(v_sub.plan_version_id, v_sub.billing_interval));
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
      FROM public.saas_entitlements e
      JOIN public.saas_plan_versions v ON v.id = p_plan_version
      CROSS JOIN LATERAL (SELECT public.saas_entitlement_usage_v1(p_org, e.key) AS used,
        CASE WHEN e.kind <> 'feature' THEN (v.entitlements->>e.key)::numeric END AS max) AS use
      WHERE e.is_active AND use.used > use.max));
END;
$function$;

CREATE FUNCTION api.saas_plan_change_quote_v1(p_plan_version_id UUID, p_interval TEXT)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  RETURN public.saas_plan_change_quote_v1(v_org, p_plan_version_id, p_interval, now());
END;
$function$;

CREATE FUNCTION api.saas_change_plan_v1(p_plan_version_id UUID, p_interval TEXT, p_subscription_version INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_sub public.saas_subscriptions%ROWTYPE;
  v_quote JSONB;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_subscription:' || v_org, 0));
  SELECT * INTO v_sub FROM public.saas_subscriptions WHERE organization_id = v_org FOR UPDATE;
  IF COALESCE(v_sub.version, 0) <> COALESCE(p_subscription_version, -1) THEN
    RAISE EXCEPTION 'The subscription changed. Reload and try again' USING ERRCODE = '40001';
  END IF;
  v_quote := public.saas_plan_change_quote_v1(v_org, p_plan_version_id, p_interval, now());
  CASE v_quote->>'effect'
    WHEN 'start', 'start_trial' THEN
      PERFORM public.saas_start_subscription_v1(v_org, p_plan_version_id, p_interval, NULL,
        CASE WHEN v_quote->>'effect' = 'start_trial' THEN (v_quote->>'trial_days')::integer ELSE 0 END, TRUE, now());
    WHEN 'switch_trial' THEN
      UPDATE public.saas_subscriptions SET plan_version_id = p_plan_version_id, billing_interval = p_interval,
        custom_price = NULL, cancel_at_period_end = FALSE, cancel_reason = NULL, version = version + 1
      WHERE organization_id = v_org;
      PERFORM public.saas_log_event_v1(v_org, 'plan.changed', p_plan_version_id, v_quote);
    WHEN 'upgrade_now' THEN
      UPDATE public.saas_subscriptions SET plan_version_id = p_plan_version_id, custom_price = NULL,
        cancel_at_period_end = FALSE, cancel_reason = NULL, scheduled_plan_version_id = NULL, scheduled_interval = NULL,
        version = version + 1
      WHERE organization_id = v_org;
      PERFORM public.saas_log_event_v1(v_org, 'plan.changed', p_plan_version_id, v_quote);
      PERFORM public.saas_issue_invoice_v1(v_org, p_plan_version_id, 'upgrade', (v_quote->>'charge_now')::numeric,
        now(), v_sub.current_period_end, now());
    ELSE
      UPDATE public.saas_subscriptions SET scheduled_plan_version_id = p_plan_version_id, scheduled_interval = p_interval,
        cancel_at_period_end = FALSE, cancel_reason = NULL, version = version + 1
      WHERE organization_id = v_org;
      PERFORM public.saas_log_event_v1(v_org, 'plan.change_scheduled', p_plan_version_id, v_quote);
  END CASE;
  RETURN v_quote;
END;
$function$;

-- cancel: ends at the close of the paid period. keep: undoes a cancellation or a scheduled change.
CREATE FUNCTION api.saas_set_cancellation_v1(p_cancel BOOLEAN, p_reason TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_sub public.saas_subscriptions%ROWTYPE;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  IF p_cancel IS NULL OR (p_cancel AND NULLIF(btrim(p_reason), '') IS NULL) THEN
    RAISE EXCEPTION 'A cancellation reason is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.saas_subscriptions SET cancel_at_period_end = p_cancel,
    cancel_reason = CASE WHEN p_cancel THEN left(btrim(p_reason), 500) END,
    scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1
  WHERE organization_id = v_org AND status <> 'canceled' RETURNING * INTO v_sub;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'There is no running subscription' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.saas_log_event_v1(v_org, CASE WHEN p_cancel THEN 'cancellation.scheduled' ELSE 'subscription.kept' END,
    v_sub.plan_version_id, jsonb_strip_nulls(jsonb_build_object('reason', v_sub.cancel_reason)));
  RETURN jsonb_build_object('cancel_at_period_end', p_cancel, 'current_period_end', v_sub.current_period_end);
END;
$function$;

CREATE FUNCTION api.saas_save_billing_profile_v1(p_profile JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  INSERT INTO public.saas_billing_profiles (organization_id, legal_name, vat_number, billing_email, address, purchase_reference)
  VALUES (v_org, left(btrim(COALESCE(p_profile->>'legal_name', '')), 200), NULLIF(left(btrim(p_profile->>'vat_number'), 50), ''),
    left(btrim(COALESCE(p_profile->>'billing_email', '')), 254), NULLIF(left(btrim(p_profile->>'address'), 500), ''),
    NULLIF(left(btrim(p_profile->>'purchase_reference'), 100), ''))
  ON CONFLICT (organization_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, vat_number = EXCLUDED.vat_number,
    billing_email = EXCLUDED.billing_email, address = EXCLUDED.address, purchase_reference = EXCLUDED.purchase_reference;
  PERFORM public.saas_log_event_v1(v_org, 'billing_details.updated', NULL);
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

-- p_action: add (bank transfer account), default, remove. Cards arrive only from a card provider.
CREATE FUNCTION api.saas_payment_method_v1(p_action TEXT, p_id UUID DEFAULT NULL, p_label TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_id UUID := p_id;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_payment_method:' || v_org, 0));
  IF p_action = 'add' THEN
    INSERT INTO public.saas_payment_methods (organization_id, kind, label, is_default)
    VALUES (v_org, 'bank_transfer', left(btrim(COALESCE(p_label, '')), 100),
      NOT EXISTS (SELECT 1 FROM public.saas_payment_methods WHERE organization_id = v_org AND is_default))
    RETURNING id INTO v_id;
  ELSIF p_action = 'default' AND EXISTS (SELECT 1 FROM public.saas_payment_methods WHERE id = p_id AND organization_id = v_org) THEN
    UPDATE public.saas_payment_methods SET is_default = FALSE WHERE organization_id = v_org AND is_default AND id <> p_id;
    UPDATE public.saas_payment_methods SET is_default = TRUE WHERE id = p_id AND organization_id = v_org;
  ELSIF p_action = 'remove' THEN
    DELETE FROM public.saas_payment_methods WHERE id = p_id AND organization_id = v_org;
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment method not found' USING ERRCODE = 'P0002'; END IF;
    UPDATE public.saas_payment_methods SET is_default = TRUE
    WHERE id = (SELECT id FROM public.saas_payment_methods WHERE organization_id = v_org ORDER BY created_at LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM public.saas_payment_methods WHERE organization_id = v_org AND is_default);
  ELSE
    RAISE EXCEPTION 'Payment method not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.saas_log_event_v1(v_org, 'payment_method.' || p_action, NULL);
  RETURN jsonb_build_object('id', v_id);
END;
$function$;

CREATE FUNCTION api.saas_report_payment_v1(p_invoice_id UUID, p_reference TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_invoice public.saas_invoices%ROWTYPE;
  v_id UUID;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  SELECT * INTO v_invoice FROM public.saas_invoices
  WHERE id = p_invoice_id AND organization_id = v_org AND status = 'open' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Open invoice not found' USING ERRCODE = 'P0002'; END IF;
  IF EXISTS (SELECT 1 FROM public.saas_payments WHERE invoice_id = p_invoice_id AND status = 'reported') THEN
    RAISE EXCEPTION 'A payment for this invoice is already waiting for confirmation' USING ERRCODE = '55000';
  END IF;
  INSERT INTO public.saas_payments (invoice_id, organization_id, kind, status, amount, currency, reference, reported_by)
  VALUES (p_invoice_id, v_org, 'bank_transfer', 'reported', v_invoice.total, v_invoice.currency,
    left(btrim(COALESCE(p_reference, '')), 100), auth.uid()) RETURNING id INTO v_id;
  PERFORM public.saas_log_event_v1(v_org, 'payment.reported', v_invoice.plan_version_id, jsonb_build_object('invoice_id', p_invoice_id));
  RETURN jsonb_build_object('id', v_id);
END;
$function$;

-------------------------------------------------------------------------------
-- 3) "Plans and subscriptions": platform staff only.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_require_platform_v1() RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF NOT COALESCE(public.is_platform_user(), FALSE) THEN
    RAISE EXCEPTION 'Only MasarX staff can do this' USING ERRCODE = '42501';
  END IF;
END;
$function$;

CREATE FUNCTION api.saas_admin_overview_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.read');
  RETURN jsonb_build_object(
    'entitlements', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', key, 'kind', kind, 'name_en', name_en, 'name_ar', name_ar)
      ORDER BY sort_order, key), '[]'::jsonb) FROM public.saas_entitlements WHERE is_active),
    'plans', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'plan_key', p.plan_key, 'name_en', p.name_en,
        'name_ar', p.name_ar, 'description_en', p.description_en, 'description_ar', p.description_ar, 'status', p.status,
        'is_public', p.is_public, 'is_default', p.is_default, 'sort_order', p.sort_order,
        'published', (SELECT public.saas_plan_version_json_v1(v.id) FROM public.saas_plan_versions v
          WHERE v.plan_id = p.id AND v.published_at IS NOT NULL ORDER BY v.version DESC LIMIT 1),
        'draft', (SELECT public.saas_plan_version_json_v1(v.id) FROM public.saas_plan_versions v
          WHERE v.plan_id = p.id AND v.published_at IS NULL),
        'subscribers', (SELECT count(*) FROM public.saas_subscriptions s JOIN public.saas_plan_versions v ON v.id = s.plan_version_id
          WHERE v.plan_id = p.id AND s.status <> 'canceled')) ORDER BY p.sort_order, p.plan_key), '[]'::jsonb)
      FROM public.saas_plans p),
    'subscriptions', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', o.id, 'organization_name', o.name,
        'status', COALESCE(s.status, 'none'), 'plan_version_id', s.plan_version_id, 'plan_name_en', p.name_en,
        'plan_name_ar', p.name_ar, 'plan_version', v.version, 'billing_interval', s.billing_interval, 'currency', v.currency,
        'price', COALESCE(s.custom_price, CASE s.billing_interval WHEN 'year' THEN v.price_year ELSE v.price_month END),
        'custom_price', s.custom_price, 'current_period_end', s.current_period_end,
        'cancel_at_period_end', COALESCE(s.cancel_at_period_end, FALSE),
        'unpaid', COALESCE(due.unpaid, 0)) ORDER BY o.name), '[]'::jsonb)
      FROM public.organizations o
      LEFT JOIN public.saas_subscriptions s ON s.organization_id = o.id
      LEFT JOIN public.saas_plan_versions v ON v.id = s.plan_version_id
      LEFT JOIN public.saas_plans p ON p.id = v.plan_id
      LEFT JOIN (SELECT organization_id, sum(total) AS unpaid FROM public.saas_invoices WHERE status = 'open'
        GROUP BY organization_id) AS due ON due.organization_id = o.id),
    'invoices', public.saas_invoices_json_v1(NULL, NULL, 500),
    'billing_policy', public.resolve_settings('saas_billing_policy', 'global', NULL),
    'enforced', public.resolve_settings('saas_entitlements_policy', 'global', NULL)->>'enforcement_mode' = 'hard_fail');
END;
$function$;

CREATE FUNCTION api.saas_admin_organization_v1(p_organization_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.read');
  RETURN public.saas_organization_plan_summary_v1(p_organization_id);
END;
$function$;

-- Creates a plan or changes its text and its draft version. Published prices change only through a new version.
CREATE FUNCTION api.saas_save_plan_v1(p_plan JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_id UUID := NULLIF(p_plan->>'id', '')::uuid;
  v_entitlements JSONB := COALESCE(p_plan->'entitlements', '{}'::jsonb);
  v_bad TEXT;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  SELECT item.key INTO v_bad FROM jsonb_each(v_entitlements) AS item(key, value)
  LEFT JOIN public.saas_entitlements e ON e.key = item.key
  WHERE e.key IS NULL OR NOT (jsonb_typeof(item.value) = 'null'
    OR (e.kind = 'feature' AND jsonb_typeof(item.value) = 'boolean')
    OR (e.kind <> 'feature' AND jsonb_typeof(item.value) = 'number' AND (item.value)::numeric >= 0)) LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid plan limit: %', v_bad USING ERRCODE = '22023';
  END IF;
  IF COALESCE((p_plan->>'is_default')::boolean, FALSE) THEN
    UPDATE public.saas_plans SET is_default = FALSE WHERE is_default AND id IS DISTINCT FROM v_id;
  END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.saas_plans (plan_key, name_en, name_ar) VALUES
      (lower(btrim(p_plan->>'plan_key')), btrim(p_plan->>'name_en'), btrim(p_plan->>'name_ar')) RETURNING id INTO v_id;
  END IF;
  UPDATE public.saas_plans SET name_en = btrim(p_plan->>'name_en'), name_ar = btrim(p_plan->>'name_ar'),
    description_en = COALESCE(btrim(p_plan->>'description_en'), ''), description_ar = COALESCE(btrim(p_plan->>'description_ar'), ''),
    is_public = COALESCE((p_plan->>'is_public')::boolean, is_public), is_default = COALESCE((p_plan->>'is_default')::boolean, is_default),
    sort_order = COALESCE((p_plan->>'sort_order')::integer, sort_order)
  WHERE id = v_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'P0002'; END IF;

  INSERT INTO public.saas_plan_versions (plan_id, version, currency, price_month, price_year, trial_days, entitlements)
  SELECT v_id, COALESCE(max(version), 0) + 1, upper(COALESCE(NULLIF(p_plan->>'currency', ''), 'SAR')),
    (p_plan->>'price_month')::numeric, (p_plan->>'price_year')::numeric, COALESCE((p_plan->>'trial_days')::integer, 0), v_entitlements
  FROM public.saas_plan_versions WHERE plan_id = v_id AND published_at IS NOT NULL
  ON CONFLICT (plan_id) WHERE published_at IS NULL DO UPDATE SET currency = EXCLUDED.currency,
    price_month = EXCLUDED.price_month, price_year = EXCLUDED.price_year, trial_days = EXCLUDED.trial_days,
    entitlements = EXCLUDED.entitlements;
  -- A draft equal to the published version is no change.
  DELETE FROM public.saas_plan_versions d USING public.saas_plan_versions v
  WHERE d.plan_id = v_id AND d.published_at IS NULL AND v.plan_id = v_id AND v.version = d.version - 1
    AND (d.currency, d.price_month, d.price_year, d.trial_days, d.entitlements)
      IS NOT DISTINCT FROM (v.currency, v.price_month, v.price_year, v.trial_days, v.entitlements);
  RETURN jsonb_build_object('id', v_id);
END;
$function$;

-- p_action: publish, archive, restore.
CREATE FUNCTION api.saas_set_plan_state_v1(p_plan_id UUID, p_action TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_version public.saas_plan_versions%ROWTYPE;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  PERFORM 1 FROM public.saas_plans WHERE id = p_plan_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Plan not found' USING ERRCODE = 'P0002'; END IF;
  IF p_action = 'publish' THEN
    SELECT * INTO v_version FROM public.saas_plan_versions WHERE plan_id = p_plan_id AND published_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'There is no draft to publish' USING ERRCODE = '55000'; END IF;
    IF v_version.price_month IS NULL AND v_version.price_year IS NULL
       AND EXISTS (SELECT 1 FROM public.saas_plans WHERE id = p_plan_id AND is_default) THEN
      RAISE EXCEPTION 'The plan for new organizations needs a price. Use 0 for a free plan' USING ERRCODE = '22023';
    END IF;
    UPDATE public.saas_plan_versions SET published_at = now(), published_by = auth.uid() WHERE id = v_version.id;
    UPDATE public.saas_plans SET status = 'active' WHERE id = p_plan_id;
  ELSIF p_action = 'archive' THEN
    UPDATE public.saas_plans SET status = 'archived', is_default = FALSE WHERE id = p_plan_id;
  ELSIF p_action = 'restore' THEN
    UPDATE public.saas_plans SET status = CASE WHEN EXISTS (SELECT 1 FROM public.saas_plan_versions
      WHERE plan_id = p_plan_id AND published_at IS NOT NULL) THEN 'active' ELSE 'draft' END WHERE id = p_plan_id;
  ELSE
    RAISE EXCEPTION 'Unknown plan action' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object('id', p_plan_id);
END;
$function$;

CREATE FUNCTION api.saas_assign_plan_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := (p_args->>'organization_id')::uuid;
  v_plan UUID := (p_args->>'plan_version_id')::uuid;
  v_interval TEXT := p_args->>'interval';
  v_price NUMERIC := (p_args->>'custom_price')::numeric;
  v_trial INTEGER := COALESCE((p_args->>'trial_days')::integer, 0);
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = v_org) THEN
    RAISE EXCEPTION 'Organization not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.saas_plan_versions v JOIN public.saas_plans p ON p.id = v.plan_id
                 WHERE v.id = v_plan AND v.published_at IS NOT NULL AND p.status = 'active') THEN
    RAISE EXCEPTION 'Choose a published plan' USING ERRCODE = '22023';
  END IF;
  IF v_trial NOT BETWEEN 0 AND 365 OR COALESCE(v_price, public.saas_price_v1(v_plan, v_interval)) IS NULL THEN
    RAISE EXCEPTION 'Set an agreed price for this plan and interval' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_subscription:' || v_org, 0));
  PERFORM public.saas_start_subscription_v1(v_org, v_plan, v_interval, v_price, v_trial,
    COALESCE((p_args->>'issue_invoice')::boolean, TRUE), now());
  PERFORM public.saas_refresh_standing_v1(v_org, now());
  RETURN jsonb_build_object('organization_id', v_org);
END;
$function$;

CREATE FUNCTION api.saas_end_subscription_v1(p_organization_id UUID, p_reason TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_plan UUID;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF NULLIF(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION 'A reason is required' USING ERRCODE = '22023'; END IF;
  UPDATE public.saas_subscriptions SET status = 'canceled', canceled_at = now(), cancel_reason = left(btrim(p_reason), 500),
    cancel_at_period_end = FALSE, scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1
  WHERE organization_id = p_organization_id AND status <> 'canceled' RETURNING plan_version_id INTO v_plan;
  IF NOT FOUND THEN RAISE EXCEPTION 'There is no running subscription' USING ERRCODE = 'P0002'; END IF;
  PERFORM public.saas_log_event_v1(p_organization_id, 'subscription.canceled', v_plan, jsonb_build_object('reason', btrim(p_reason)));
  RETURN jsonb_build_object('organization_id', p_organization_id);
END;
$function$;

-- Agreed limits for one organization, stored as its own saas_entitlements_policy. NULL removes a limit's override.
CREATE FUNCTION api.saas_save_agreed_limits_v1(p_organization_id UUID, p_limits JSONB, p_reason TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_policy JSONB;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_organization_id) THEN
    RAISE EXCEPTION 'Organization not found' USING ERRCODE = 'P0002';
  END IF;
  IF jsonb_typeof(p_limits) IS DISTINCT FROM 'object' OR NULLIF(btrim(p_reason), '') IS NULL OR EXISTS (
    SELECT 1 FROM jsonb_each(p_limits) AS item(key, value) LEFT JOIN public.saas_entitlements e ON e.key = item.key
    WHERE e.key IS NULL OR e.kind = 'feature'
      OR NOT (jsonb_typeof(item.value) = 'null' OR (jsonb_typeof(item.value) = 'number' AND (item.value)::numeric >= 0))) THEN
    RAISE EXCEPTION 'Agreed limits must be numbers, with a reason' USING ERRCODE = '22023';
  END IF;
  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{"version":1}'::jsonb);
  v_policy := jsonb_set(v_policy, '{limits}', (
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb) FROM (
      SELECT item FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_policy->'limits') = 'array' THEN v_policy->'limits' ELSE '[]'::jsonb END) AS item
      WHERE NOT p_limits ? (item->>'metric_key')
      UNION ALL
      SELECT jsonb_build_object('metric_key', key, 'period', 'month', 'max', value)
      FROM jsonb_each(p_limits) AS given(key, value) WHERE jsonb_typeof(value) = 'number') AS merged));
  PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', p_organization_id, v_policy,
    'saas_save_agreed_limits_v1:' || auth.uid(), 1, btrim(p_reason));
  PERFORM public.saas_log_event_v1(p_organization_id, 'limits.agreed', NULL, jsonb_build_object('limits', p_limits, 'reason', btrim(p_reason)));
  RETURN jsonb_build_object('organization_id', p_organization_id);
END;
$function$;

-- p_action: confirm (a reported or direct payment), reject (a reported payment), void (the invoice).
CREATE FUNCTION api.saas_review_invoice_v1(p_invoice_id UUID, p_action TEXT, p_note TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_invoice public.saas_invoices%ROWTYPE;
  v_note TEXT := NULLIF(left(btrim(p_note), 500), '');
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  SELECT * INTO v_invoice FROM public.saas_invoices WHERE id = p_invoice_id AND status = 'open' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Open invoice not found' USING ERRCODE = 'P0002'; END IF;
  IF p_action = 'confirm' THEN
    UPDATE public.saas_payments SET status = 'confirmed', reviewed_by = auth.uid(), reviewed_at = now(), review_note = v_note
    WHERE invoice_id = p_invoice_id AND status = 'reported';
    IF NOT FOUND THEN
      IF v_note IS NULL THEN RAISE EXCEPTION 'A payment reference is required' USING ERRCODE = '22023'; END IF;
      INSERT INTO public.saas_payments (invoice_id, organization_id, kind, status, amount, currency, reference, reviewed_by, reviewed_at)
      VALUES (p_invoice_id, v_invoice.organization_id, 'bank_transfer', 'confirmed', v_invoice.total, v_invoice.currency,
        v_note, auth.uid(), now());
    END IF;
    UPDATE public.saas_invoices SET status = 'paid', paid_at = now() WHERE id = p_invoice_id;
  ELSIF v_note IS NULL THEN
    RAISE EXCEPTION 'A reason is required' USING ERRCODE = '22023';
  ELSIF p_action = 'reject' THEN
    UPDATE public.saas_payments SET status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now(), review_note = v_note
    WHERE invoice_id = p_invoice_id AND status = 'reported';
    IF NOT FOUND THEN RAISE EXCEPTION 'No payment is waiting for confirmation' USING ERRCODE = 'P0002'; END IF;
  ELSIF p_action = 'void' THEN
    UPDATE public.saas_payments SET status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now(), review_note = v_note
    WHERE invoice_id = p_invoice_id AND status = 'reported';
    UPDATE public.saas_invoices SET status = 'void', voided_at = now(), void_reason = v_note WHERE id = p_invoice_id;
  ELSE
    RAISE EXCEPTION 'Unknown invoice action' USING ERRCODE = '22023';
  END IF;
  PERFORM public.saas_log_event_v1(v_invoice.organization_id,
    CASE p_action WHEN 'confirm' THEN 'payment.confirmed' WHEN 'reject' THEN 'payment.rejected' ELSE 'invoice.voided' END,
    v_invoice.plan_version_id, jsonb_strip_nulls(jsonb_build_object('invoice_id', p_invoice_id, 'note', v_note)));
  PERFORM public.saas_refresh_standing_v1(v_invoice.organization_id, now());
  RETURN jsonb_build_object('id', p_invoice_id);
END;
$function$;

CREATE FUNCTION api.saas_save_billing_settings_v1(p_policy JSONB, p_enforced BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_actor TEXT := 'saas_save_billing_settings_v1:' || auth.uid();
  v_row RECORD;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF p_policy IS DISTINCT FROM public.resolve_settings('saas_billing_policy', 'global', NULL) THEN
    PERFORM public.upsert_settings_value_v1('saas_billing_policy', 'global', NULL, p_policy, v_actor, 1, 'Billing settings changed');
  END IF;
  -- Organizations with agreed limits hold their own copy of the switch.
  FOR v_row IN SELECT scope_type, scope_id, cached_value FROM public.settings
    WHERE category = 'saas_entitlements_policy'
      AND (cached_value->>'enforcement_mode' = 'hard_fail') IS DISTINCT FROM p_enforced
  LOOP
    PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', v_row.scope_type, v_row.scope_id,
      v_row.cached_value || jsonb_build_object('enforcement_mode', CASE WHEN p_enforced THEN 'hard_fail' ELSE 'log_only' END),
      v_actor, 1, 'Plan limit blocking changed');
  END LOOP;
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

-------------------------------------------------------------------------------
-- 4) Grants
-------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.saas_log_event_v1(UUID, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_price_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_period_end_v1(TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_issue_invoice_v1(UUID, UUID, TEXT, NUMERIC, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_start_subscription_v1(UUID, UUID, TEXT, NUMERIC, INTEGER, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_refresh_standing_v1(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_billing_run_v1(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_new_organization_plan_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_plan_version_json_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_organization_plan_summary_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_invoices_json_v1(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_plan_change_quote_v1(UUID, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_require_platform_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_organization_plan_summary_v1(UUID) TO service_role;

REVOKE ALL ON FUNCTION api.saas_billing_overview_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_plan_change_quote_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_change_plan_v1(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_set_cancellation_v1(BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_billing_profile_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_payment_method_v1(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_report_payment_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_admin_overview_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_admin_organization_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_plan_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_set_plan_state_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_assign_plan_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_end_subscription_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_agreed_limits_v1(UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_review_invoice_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_billing_overview_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_plan_change_quote_v1(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_change_plan_v1(UUID, TEXT, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_set_cancellation_v1(BOOLEAN, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_billing_profile_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_payment_method_v1(TEXT, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_report_payment_v1(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_admin_overview_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_admin_organization_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_plan_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_set_plan_state_v1(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_assign_plan_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_end_subscription_v1(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_agreed_limits_v1(UUID, JSONB, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_review_invoice_v1(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) TO authenticated;

-------------------------------------------------------------------------------
-- 5) Hourly run and menu entries
-------------------------------------------------------------------------------
SELECT cron.schedule('saas_billing_run_hourly', '7 * * * *', 'SELECT public.saas_billing_run_v1()');

DO $navigation$
DECLARE
  v_row RECORD;
  v_items CONSTANT JSONB := '[
    {"id":"platform-subscription","key":"platform-subscription","label":"Plan & billing","icon":"wallet","href":"/platform/subscription","route":"/platform/subscription","capability":"saas_billing.read"},
    {"id":"platform-plans","key":"platform-plans","label":"Plans & subscriptions","icon":"layers","href":"/platform/plans","route":"/platform/plans","capability":"saas_plans.read","required_scope_type":"platform"}]';
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, jsonb_set(sv.value, '{apps,console,sections}', (
      SELECT jsonb_agg(CASE WHEN section->>'id' = 'platform'
        THEN jsonb_set(section, '{items}', COALESCE(section->'items', '[]'::jsonb) || v_items) ELSE section END ORDER BY position)
      FROM jsonb_array_elements(sv.value#>'{apps,console,sections}') WITH ORDINALITY AS listed(section, position))) AS value
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'ui_navigation'
      AND sv.value#>'{apps,console,sections}' @> '[{"id":"platform"}]'::jsonb
      AND NOT sv.value#>'{apps,console,sections}' @> '[{"id":"platform","items":[{"id":"platform-plans"}]}]'::jsonb
  LOOP
    PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id, v_row.value,
      'migration:20261225140200_saas_billing_api_v1.sql', v_row.schema_version, 'Add plan and billing pages');
  END LOOP;
END;
$navigation$;

COMMIT;

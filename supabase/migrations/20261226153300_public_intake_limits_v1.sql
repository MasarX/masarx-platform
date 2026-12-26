-- The three public forms (organization signup, driver application, demo request) counted earlier rows per address and then
-- inserted, so parallel calls passed the limit, and an attempt that matched an existing row was never counted. Each form now
-- counts under a lock per address, and duplicate attempts are logged in public_tracking_access_events and counted.
-- The duplicate answer of the two signups carries attempt_id, a reference the Edge function can return instead of the id
-- of somebody else's application. Reviewers and older Edge code still get the existing fields.
--
-- Text has a length limit: longer text answers field_too_long. What the browser adds itself (page, referrer, locale,
-- origin) is cut to size instead.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.tenant_signup_request_create_core_v1(p_email text, p_full_name text, p_organization_name text, p_organization_slug text DEFAULT NULL::text, p_website_url text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_locale text DEFAULT NULL::text, p_page_url text DEFAULT NULL::text, p_referrer text DEFAULT NULL::text, p_origin text DEFAULT NULL::text, p_marketing jsonb DEFAULT '{}'::jsonb, p_ip_hash text DEFAULT NULL::text, p_turnstile_verified boolean DEFAULT false, p_reviewer_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB;
  v_reviewer JSONB;
  v_enabled BOOLEAN;
  v_turnstile_required BOOLEAN;
  v_window_seconds INT;
  v_max_requests INT;
  v_dedupe_seconds INT;

  v_now TIMESTAMPTZ := now();
  v_id UUID := gen_random_uuid();

  v_email TEXT := lower(btrim(COALESCE(p_email, '')));
  v_full_name TEXT := btrim(COALESCE(p_full_name, ''));
  v_org_name TEXT := btrim(COALESCE(p_organization_name, ''));
  v_org_slug TEXT := NULLIF(btrim(COALESCE(p_organization_slug, '')), '');
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(p_ip_hash, '')), '');

  v_email_domain TEXT := lower(split_part(v_email, '@', 2));
  v_allow_domains TEXT[] := ARRAY[]::TEXT[];
  v_block_domains TEXT[] := ARRAY[]::TEXT[];

  v_approval_mode TEXT := 'required';
  v_auto_approve BOOLEAN := FALSE;

  v_recent_count INT := 0;
  v_existing RECORD;
  v_attempt_id UUID := gen_random_uuid();

  v_task_enabled BOOLEAN;
  v_task_org_slug TEXT;
  v_task_type_key TEXT;
  v_task_queue TEXT;
  v_task_priority INT;
  v_task_sla_minutes INT;
  v_task_org_id UUID;
  v_task_id UUID := NULL;
  v_task_workflow_run_id UUID := NULL;
  v_dispatch_result JSONB := '{}'::jsonb;
  v_step_result JSONB := '{}'::jsonb;

  v_invite_redirect_to TEXT;
BEGIN
  IF p_reviewer_user_id IS NOT NULL THEN
    v_reviewer := public.tenant_signup_assert_reviewer_v1();
    IF p_reviewer_user_id IS DISTINCT FROM auth.uid()
       OR v_reviewer->>'user_id' IS DISTINCT FROM p_reviewer_user_id::TEXT THEN
      RAISE EXCEPTION 'tenant_signup reviewer actor mismatch' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_policy := public.tenant_signup_policy_v1();

  v_enabled := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['enabled'], FALSE);
  IF NOT v_enabled THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'disabled'));
  END IF;

  v_turnstile_required := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['turnstile', 'required'], TRUE);
  IF p_reviewer_user_id IS NULL AND v_turnstile_required AND NOT COALESCE(p_turnstile_verified, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'turnstile_required'));
  END IF;

  IF v_email = '' OR position('@' IN v_email) < 2 OR position('.' IN v_email_domain) < 2 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_email'));
  END IF;

  IF v_full_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'full_name_required'));
  END IF;

  IF v_org_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'organization_required'));
  END IF;

  IF char_length(v_email) > 254
    OR char_length(v_full_name) > 200
    OR char_length(v_org_name) > 200
    OR char_length(v_org_slug) > 100
    OR char_length(p_website_url) > 2048
    OR char_length(p_phone) > 40
    OR char_length(p_notes) > 4000
    OR char_length(p_marketing::text) > 8192 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'field_too_long'));
  END IF;

  v_allow_domains := public.tenant_signup_jsonb_text_array_v1(v_policy #> ARRAY['email_domains', 'allowlist']);
  v_block_domains := public.tenant_signup_jsonb_text_array_v1(v_policy #> ARRAY['email_domains', 'blocklist']);

  IF array_length(v_allow_domains, 1) IS NOT NULL
     AND NOT (v_email_domain = ANY(v_allow_domains)) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'domain_not_allowed'));
  END IF;

  IF array_length(v_block_domains, 1) IS NOT NULL
     AND v_email_domain = ANY(v_block_domains) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'domain_blocked'));
  END IF;

  v_window_seconds := public.tenant_signup_policy_int_v1(v_policy, ARRAY['rate_limit', 'window_seconds'], 60, 1, 86400);
  v_max_requests := public.tenant_signup_policy_int_v1(v_policy, ARRAY['rate_limit', 'max_requests'], 10, 0, 100000);

  IF p_reviewer_user_id IS NOT NULL AND v_max_requests <= 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reviewer_rate_limit_required'));
  END IF;

  IF v_ip_hash IS NOT NULL AND v_max_requests > 0 THEN
    IF NOT public.public_request_lock_v1('tenant_signup:' || v_ip_hash) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
    SELECT COUNT(*)
      INTO v_recent_count
      FROM public.tenant_signup_requests r
     WHERE r.ip_hash = v_ip_hash
       AND r.created_at >= (v_now - (v_window_seconds || ' seconds')::interval);

    v_recent_count := v_recent_count + (
      SELECT count(*)
        FROM public.public_tracking_access_events e
       WHERE e.action_name = 'tenant_signup'
         AND e.ip_hash = v_ip_hash
         AND e.created_at >= workflow_now() - make_interval(secs => v_window_seconds)
    );

    IF v_recent_count >= v_max_requests THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
  END IF;

  v_dedupe_seconds := public.tenant_signup_policy_int_v1(v_policy, ARRAY['dedupe', 'window_seconds'], 86400, 0, 2592000);
  IF v_dedupe_seconds > 0 THEN
    SELECT r.id, r.status, r.created_at
      INTO v_existing
      FROM public.tenant_signup_requests r
     WHERE lower(r.email) = v_email
       AND r.created_at >= (v_now - (v_dedupe_seconds || ' seconds')::interval)
     ORDER BY r.created_at DESC
     LIMIT 1;

    IF v_existing.id IS NOT NULL THEN
      v_approval_mode := lower(COALESCE(NULLIF(v_policy->>'approval_mode', ''), 'required'));
      IF v_approval_mode NOT IN ('required', 'auto') THEN
        v_approval_mode := 'required';
      END IF;

      -- A reviewer who saves the same request again does not use up their own limit.
      IF v_ip_hash IS NOT NULL AND p_reviewer_user_id IS NULL THEN
        v_attempt_id := public.public_tracking_log_event_v1('tenant_signup', v_ip_hash, NULL, 'deduped',
          p_metadata => jsonb_build_object('request_id', v_existing.id));
      END IF;

      RETURN jsonb_build_object(
        'ok', TRUE,
        'id', v_existing.id,
        'attempt_id', v_attempt_id,
        'status', COALESCE(v_existing.status, 'pending'),
        'deduped', TRUE,
        'approval_mode', v_approval_mode,
        'auto_approve', (v_approval_mode = 'auto')
      );
    END IF;
  END IF;

  v_approval_mode := lower(COALESCE(NULLIF(v_policy->>'approval_mode', ''), 'required'));
  IF v_approval_mode NOT IN ('required', 'auto') THEN
    v_approval_mode := 'required';
  END IF;
  v_auto_approve := (v_approval_mode = 'auto');

  v_invite_redirect_to := NULLIF(btrim(COALESCE(v_policy #>> ARRAY['onboarding', 'invite_redirect_to'], '')), '');

  INSERT INTO public.tenant_signup_requests (
    id,
    created_at,
    updated_at,
    status,
    email,
    full_name,
    organization_name,
    organization_slug,
    website_url,
    phone,
    notes,
    locale,
    page_url,
    referrer,
    origin,
    marketing,
    metadata,
    ip_hash,
    turnstile_verified
  ) VALUES (
    v_id,
    v_now,
    v_now,
    'pending',
    v_email,
    v_full_name,
    v_org_name,
    v_org_slug,
    NULLIF(btrim(COALESCE(p_website_url, '')), ''),
    NULLIF(btrim(COALESCE(p_phone, '')), ''),
    NULLIF(btrim(COALESCE(p_notes, '')), ''),
    left(NULLIF(btrim(COALESCE(p_locale, '')), ''), 35),
    left(NULLIF(btrim(COALESCE(p_page_url, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_referrer, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_origin, '')), ''), 2048),
    COALESCE(p_marketing, '{}'::jsonb),
    jsonb_build_object(
      'approval_mode', v_approval_mode,
      'created_via', 'tenant_signup_request_create_v1'
    ) || CASE WHEN p_reviewer_user_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
      'created_via', 'tenant_signup_request_create_reviewer_v1',
      'created_by_user_id', p_reviewer_user_id,
      'source', 'console.organizations.requests'
    ) END,
    v_ip_hash,
    CASE WHEN p_reviewer_user_id IS NULL THEN COALESCE(p_turnstile_verified, FALSE) ELSE FALSE END
  );

  v_task_enabled := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['notifications', 'reviewer_in_app'], TRUE);

  IF v_task_enabled THEN
    BEGIN
      v_task_org_slug := NULLIF(btrim(COALESCE(v_policy #>> ARRAY['task', 'organization_slug'], '')), '');
      IF v_task_org_slug IS NULL THEN
        v_task_org_slug := 'global-root';
      END IF;

      SELECT o.id
        INTO v_task_org_id
        FROM public.organizations o
       WHERE o.slug = v_task_org_slug
       LIMIT 1;

      IF v_task_org_id IS NOT NULL THEN
        v_task_type_key := lower(COALESCE(NULLIF(btrim(v_policy #>> ARRAY['task', 'task_type_key']), ''), 'tenant_signup_review'));
        v_task_queue := NULLIF(btrim(COALESCE(v_policy #>> ARRAY['task', 'queue_key'], '')), '');
        v_task_priority := public.tenant_signup_policy_int_v1(v_policy, ARRAY['task', 'priority'], 40, 0, 1000);
        v_task_sla_minutes := public.tenant_signup_policy_int_v1(v_policy, ARRAY['task', 'sla_minutes'], 60, 1, 10080);

        v_dispatch_result := public.run_workflow_binding_stage_v1(
          jsonb_build_object(
            'binding_key', 'tenant_signup',
            'stage_key', 'review_requested',
            'organization_id', v_task_org_id,
            'resource_type', 'tenant_signup_request',
            'resource_id', v_id,
            'actor_system', 'tenant-signup-intake',
            'source_function', 'tenant_signup_request_create_v1',
            'idempotency_key', format('tenant_signup_review:%s', v_id),
            'context', jsonb_build_object(
              'binding_payload',
              jsonb_build_object(
                'task',
                jsonb_strip_nulls(
                  jsonb_build_object(
                    'organization_id', v_task_org_id,
                    'task_type_key', v_task_type_key,
                    'resource_type', 'tenant_signup_request',
                    'resource_id', v_id,
                    'queue_key', v_task_queue,
                    'priority', v_task_priority,
                    'sla_minutes', v_task_sla_minutes,
                    'idempotency_key', format('tenant_signup_review:%s', v_id),
                    'metadata', jsonb_build_object(
                      'request_id', v_id,
                      'email', v_email,
                      'full_name', v_full_name,
                      'organization_name', v_org_name
                    ),
                    'actor_system', 'tenant-signup-intake'
                  )
                )
              )
            )
          )
        );

        v_step_result := public.workflow_binding_dispatch_step_result_v1(v_dispatch_result);
        BEGIN v_task_id := NULLIF(v_step_result->>'task_id', '')::UUID; EXCEPTION WHEN others THEN v_task_id := NULL; END;
        BEGIN v_task_workflow_run_id := NULLIF(v_step_result->>'workflow_run_id', '')::UUID; EXCEPTION WHEN others THEN v_task_workflow_run_id := NULL; END;
      END IF;
    EXCEPTION
      WHEN others THEN
        UPDATE public.tenant_signup_requests
           SET last_error_code = 'task_enqueue_failed',
               last_error_message = left(SQLERRM, 800),
               last_error_at = now(),
               decision_metadata = COALESCE(decision_metadata, '{}'::jsonb)
                 || jsonb_build_object('task_enqueue_error', left(SQLERRM, 800))
         WHERE id = v_id;
    END;
  END IF;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'ok', TRUE,
      'id', v_id,
      'status', 'pending',
      'approval_mode', v_approval_mode,
      'auto_approve', v_auto_approve,
      'invite_redirect_to', v_invite_redirect_to,
      'task_id', v_task_id,
      'workflow_run_id', v_task_workflow_run_id,
      'dispatch_id', NULLIF(v_dispatch_result->>'dispatch_id', '')::UUID,
      'binding_workflow_run_id', NULLIF(v_dispatch_result->>'workflow_run_id', '')::UUID
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_signup_request_create_core_v1(text, text, text, text, text, text, text, text, text, text, text, jsonb, text, boolean, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_participant_request_create_v1(p_requested_participant_type_key text, p_email text, p_full_name text, p_organization_name text, p_organization_slug text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_website_url text DEFAULT NULL::text, p_locale text DEFAULT NULL::text, p_page_url text DEFAULT NULL::text, p_referrer text DEFAULT NULL::text, p_origin text DEFAULT NULL::text, p_experience_summary text DEFAULT NULL::text, p_capabilities_requested jsonb DEFAULT '[]'::jsonb, p_verification_documents jsonb DEFAULT '[]'::jsonb, p_marketing jsonb DEFAULT '{}'::jsonb, p_metadata jsonb DEFAULT '{}'::jsonb, p_requested_organization_id uuid DEFAULT NULL::uuid, p_requested_by_user_id uuid DEFAULT NULL::uuid, p_ip_hash text DEFAULT NULL::text, p_turnstile_verified boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_type_key TEXT := lower(btrim(COALESCE(p_requested_participant_type_key, '')));
  v_email TEXT := lower(btrim(COALESCE(p_email, '')));
  v_phone TEXT := NULLIF(regexp_replace(COALESCE(p_phone, ''), '[^0-9]+', '', 'g'), '');
  v_employee_id TEXT := NULLIF(lower(btrim(COALESCE(p_marketing->>'employee_or_contractor_id', ''))), '');
  v_full_name TEXT := btrim(COALESCE(p_full_name, ''));
  v_org_name TEXT := btrim(COALESCE(p_organization_name, ''));
  v_org_slug TEXT := NULLIF(btrim(COALESCE(p_organization_slug, '')), '');
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(p_ip_hash, '')), '');
  v_now TIMESTAMPTZ := now();
  v_policy JSONB;
  v_window_seconds INT;
  v_max_requests INT;
  v_dedupe_seconds INT;
  v_recent_count INT := 0;
  v_existing public.marketplace_participant_requests%ROWTYPE;
  v_dedupe_reason TEXT;
  v_attempt_id UUID := gen_random_uuid();
  v_scope_key TEXT;
  v_request_id UUID := gen_random_uuid();
  v_status_token UUID := gen_random_uuid();
  v_task_enabled BOOLEAN := TRUE;
  v_task_org_slug TEXT := 'global-root';
  v_task_type_key TEXT := 'marketplace_participant_review';
  v_task_queue TEXT := 'marketplace_participant_review';
  v_task_priority INT := 45;
  v_task_sla_minutes INT := 120;
  v_task_org_id UUID := NULL;
  v_task_id UUID := NULL;
  v_workflow_run_id UUID := NULL;
BEGIN
  v_policy := public.marketplace_compliance_policy_v1(jsonb_build_object(
    'organization_id', p_requested_organization_id,
    'participant_type_key', v_type_key
  ));

  IF NOT public.tenant_signup_policy_bool_v1(v_policy, ARRAY['enabled'], FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'disabled'));
  END IF;
  IF p_requested_organization_id IS NULL
     AND NOT public.tenant_signup_policy_bool_v1(
       v_policy, ARRAY['participant_types', v_type_key, 'allow_public_intake'], FALSE
     ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'public_intake_not_allowed'));
  END IF;
  IF public.tenant_signup_policy_bool_v1(v_policy, ARRAY['turnstile', 'required'], TRUE)
     AND NOT COALESCE(p_turnstile_verified, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'turnstile_required'));
  END IF;
  IF v_type_key = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_type_required'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.marketplace_registry_entries e
    WHERE e.registry_type = 'participant_type'
      AND e.entry_key = v_type_key
      AND e.is_active
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_type_invalid'));
  END IF;
  IF v_email = '' OR position('@' IN v_email) < 2 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_email'));
  END IF;
  IF v_full_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'full_name_required'));
  END IF;
  IF v_org_name = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'organization_required'));
  END IF;

  IF char_length(v_email) > 254
    OR char_length(v_full_name) > 200
    OR char_length(v_org_name) > 200
    OR char_length(v_org_slug) > 100
    OR char_length(p_phone) > 40
    OR char_length(p_website_url) > 2048
    OR char_length(p_experience_summary) > 4000
    OR char_length(p_capabilities_requested::text) > 8192
    OR char_length(p_verification_documents::text) > 65536
    OR char_length(p_marketing::text) > 8192 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'field_too_long'));
  END IF;

  v_window_seconds := public.tenant_signup_policy_int_v1(
    v_policy, ARRAY['rate_limit', 'window_seconds'], 60, 1, 86400
  );
  v_max_requests := public.tenant_signup_policy_int_v1(
    v_policy, ARRAY['rate_limit', 'max_requests'], 10, 0, 100000
  );
  v_dedupe_seconds := public.tenant_signup_policy_int_v1(
    v_policy, ARRAY['dedupe', 'window_seconds'], 86400, 0, 31536000
  );

  IF v_ip_hash IS NOT NULL AND v_max_requests > 0 THEN
    IF NOT public.public_request_lock_v1('marketplace_signup:' || v_ip_hash) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
    SELECT count(*) INTO v_recent_count
    FROM public.marketplace_participant_requests r
    WHERE r.ip_hash = v_ip_hash
      AND r.created_at >= v_now - make_interval(secs => v_window_seconds);

    v_recent_count := v_recent_count + (
      SELECT count(*)
        FROM public.public_tracking_access_events e
       WHERE e.action_name = 'marketplace_signup'
         AND e.ip_hash = v_ip_hash
         AND e.created_at >= workflow_now() - make_interval(secs => v_window_seconds)
    );

    IF v_recent_count >= v_max_requests THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
  END IF;

  v_scope_key := CASE
    WHEN p_requested_organization_id IS NOT NULL
      THEN 'organization:' || p_requested_organization_id::TEXT
    ELSE 'public:' || lower(v_org_name) || ':' || lower(COALESCE(v_org_slug, ''))
  END;

  -- Fixed lock order serializes every canonical identity in the exact request scope.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'marketplace_participant_request:' || v_scope_key || ':' || v_type_key || ':email:' || v_email, 0
  ));
  IF v_phone IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'marketplace_participant_request:' || v_scope_key || ':' || v_type_key || ':phone:' || v_phone, 0
    ));
  END IF;
  IF v_employee_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'marketplace_participant_request:' || v_scope_key || ':' || v_type_key || ':employee:' || v_employee_id, 0
    ));
  END IF;

  IF v_dedupe_seconds > 0 THEN
    SELECT r.* INTO v_existing
    FROM public.marketplace_participant_requests r
    WHERE r.requested_participant_type_key = v_type_key
      AND (
        (p_requested_organization_id IS NOT NULL AND r.requested_organization_id = p_requested_organization_id)
        OR (
          p_requested_organization_id IS NULL
          AND r.requested_organization_id IS NULL
          AND lower(btrim(r.organization_name)) = lower(v_org_name)
          AND lower(btrim(COALESCE(r.organization_slug, ''))) = lower(COALESCE(v_org_slug, ''))
        )
      )
      AND r.created_at >= v_now - make_interval(secs => v_dedupe_seconds)
      AND (
        lower(r.email) = v_email
        OR (v_phone IS NOT NULL AND regexp_replace(COALESCE(r.phone, ''), '[^0-9]+', '', 'g') = v_phone)
        OR (
          v_employee_id IS NOT NULL
          AND lower(btrim(COALESCE(r.marketing->>'employee_or_contractor_id', ''))) = v_employee_id
        )
      )
    ORDER BY
      CASE
        WHEN lower(r.email) = v_email THEN 1
        WHEN v_phone IS NOT NULL
          AND regexp_replace(COALESCE(r.phone, ''), '[^0-9]+', '', 'g') = v_phone THEN 2
        ELSE 3
      END,
      r.created_at DESC
    LIMIT 1;

    IF v_existing.id IS NOT NULL THEN
      v_dedupe_reason := CASE
        WHEN lower(v_existing.email) = v_email THEN 'email'
        WHEN v_phone IS NOT NULL
          AND regexp_replace(COALESCE(v_existing.phone, ''), '[^0-9]+', '', 'g') = v_phone THEN 'phone'
        ELSE 'employee_or_contractor_id'
      END;
      IF v_ip_hash IS NOT NULL THEN
        v_attempt_id := public.public_tracking_log_event_v1('marketplace_signup', v_ip_hash, NULL, 'deduped',
          p_metadata => jsonb_build_object('request_id', v_existing.id));
      END IF;
      RETURN jsonb_build_object(
        'ok', TRUE,
        'id', v_existing.id,
        'attempt_id', v_attempt_id,
        'status', v_existing.status,
        'deduped', TRUE,
        'dedupe_reason', v_dedupe_reason
      );
    END IF;
  END IF;

  INSERT INTO public.marketplace_participant_requests (
    id, status, requested_participant_type_key, requested_by_user_id,
    requested_organization_id, email, full_name, organization_name,
    organization_slug, phone, website_url, locale, page_url, referrer, origin,
    experience_summary, capabilities_requested, verification_documents,
    marketing, metadata, ip_hash, turnstile_verified, public_status_token
  ) VALUES (
    v_request_id, 'pending', v_type_key, p_requested_by_user_id,
    p_requested_organization_id, v_email, v_full_name, v_org_name,
    v_org_slug, NULLIF(btrim(COALESCE(p_phone, '')), ''),
    NULLIF(btrim(COALESCE(p_website_url, '')), ''),
    left(NULLIF(btrim(COALESCE(p_locale, '')), ''), 35),
    left(NULLIF(btrim(COALESCE(p_page_url, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_referrer, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_origin, '')), ''), 2048),
    NULLIF(btrim(COALESCE(p_experience_summary, '')), ''),
    CASE WHEN jsonb_typeof(p_capabilities_requested) = 'array' THEN p_capabilities_requested ELSE '[]'::jsonb END,
    CASE WHEN jsonb_typeof(p_verification_documents) = 'array' THEN p_verification_documents ELSE '[]'::jsonb END,
    COALESCE(p_marketing, '{}'::jsonb), COALESCE(p_metadata, '{}'::jsonb),
    v_ip_hash, COALESCE(p_turnstile_verified, FALSE), v_status_token
  );

  v_task_enabled := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['task', 'enabled'], TRUE);
  v_task_org_slug := COALESCE(NULLIF(v_policy #>> ARRAY['task', 'organization_slug'], ''), 'global-root');
  v_task_type_key := COALESCE(NULLIF(v_policy #>> ARRAY['task', 'task_type_key'], ''), 'marketplace_participant_review');
  v_task_queue := COALESCE(NULLIF(v_policy #>> ARRAY['task', 'queue_key'], ''), 'marketplace_participant_review');
  v_task_priority := public.tenant_signup_policy_int_v1(v_policy, ARRAY['task', 'priority'], 45, 0, 1000);
  v_task_sla_minutes := public.tenant_signup_policy_int_v1(v_policy, ARRAY['task', 'sla_minutes'], 120, 0, 10080);

  IF v_task_enabled THEN
    SELECT o.id INTO v_task_org_id
    FROM public.organizations o
    WHERE o.slug = v_task_org_slug
    LIMIT 1;
    IF v_task_org_id IS NOT NULL THEN
      BEGIN
        SELECT t.task_id, t.workflow_run_id INTO v_task_id, v_workflow_run_id
        FROM public.create_task_system_v1(jsonb_build_object(
          'task_type_key', v_task_type_key,
          'context', jsonb_build_object(
            'organization_id', v_task_org_id,
            'marketplace_participant_request_id', v_request_id,
            'requested_participant_type_key', v_type_key,
            'requested_organization_id', p_requested_organization_id
          ),
          'resource_type', 'marketplace_participant_request',
          'resource_id', v_request_id,
          'queue_key', v_task_queue,
          'priority', v_task_priority,
          'sla_minutes', v_task_sla_minutes,
          'idempotency_key', 'marketplace-participant-request:' || v_request_id::TEXT,
          'metadata', jsonb_build_object(
            'organization_id', v_task_org_id,
            'source', 'marketplace_participant_request_create_v1'
          ),
          'actor_system', 'marketplace_participant_request_create_v1'
        )) AS t;
      EXCEPTION WHEN others THEN
        PERFORM public.marketplace_participant_request_record_error_v1(
          v_request_id, 'task_create_failed', SQLERRM, jsonb_build_object('sqlstate', SQLSTATE)
        );
      END;
    END IF;
  END IF;

  PERFORM public.marketplace_append_event_v1(
    COALESCE(p_requested_organization_id, public.marketplace_system_org_id_v1()),
    'marketplace_participant_request', v_request_id, 'participant_request.created',
    jsonb_build_object(
      'requested_participant_type_key', v_type_key,
      'task_id', v_task_id,
      'workflow_run_id', v_workflow_run_id
    )
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'id', v_request_id,
    'status', 'pending',
    'task_id', v_task_id,
    'workflow_run_id', v_workflow_run_id,
    'application_status_token', v_status_token
  ));
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_participant_request_create_v1(text, text, text, text, text, text, text, text, text, text, text, text, jsonb, jsonb, jsonb, jsonb, uuid, uuid, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_participant_request_create_v1(text, text, text, text, text, text, text, text, text, text, text, text, jsonb, jsonb, jsonb, jsonb, uuid, uuid, text, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.marketing_demo_request_create_v1(p_email text, p_company text, p_volume text DEFAULT NULL::text, p_role text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_locale text DEFAULT NULL::text, p_page_url text DEFAULT NULL::text, p_referrer text DEFAULT NULL::text, p_origin text DEFAULT NULL::text, p_marketing jsonb DEFAULT '{}'::jsonb, p_ip_hash text DEFAULT NULL::text, p_turnstile_verified boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB;
  v_enabled BOOLEAN;
  v_turnstile_required BOOLEAN;
  v_window_seconds INT;
  v_max_requests INT;
  v_dedupe_seconds INT;
  v_now TIMESTAMPTZ := now();
  v_id UUID := gen_random_uuid();
  v_email TEXT := btrim(COALESCE(p_email, ''));
  v_company TEXT := btrim(COALESCE(p_company, ''));
  v_ip_hash TEXT := NULLIF(btrim(COALESCE(p_ip_hash, '')), '');
  v_recent_count INT := 0;
BEGIN
  v_policy := public.resolve_settings_merged('marketing_demo_intake_policy', 'global', NULL::uuid);

  v_enabled := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, FALSE);
  IF NOT v_enabled THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'disabled'));
  END IF;

  v_turnstile_required := COALESCE(NULLIF(v_policy#>>'{turnstile,required}', '')::BOOLEAN, TRUE);
  IF v_turnstile_required AND NOT COALESCE(p_turnstile_verified, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'turnstile_required'));
  END IF;

  IF v_email = '' OR position('@' IN v_email) = 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_email'));
  END IF;

  IF v_company = '' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'company_required'));
  END IF;

  IF char_length(v_email) > 254
    OR char_length(v_company) > 200
    OR char_length(p_volume) > 200
    OR char_length(p_role) > 200
    OR char_length(p_notes) > 4000
    OR char_length(p_marketing::text) > 8192 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'field_too_long'));
  END IF;

  v_window_seconds := COALESCE(NULLIF(v_policy#>>'{rate_limit,window_seconds}', '')::INT, 60);
  v_max_requests := COALESCE(NULLIF(v_policy#>>'{rate_limit,max_requests}', '')::INT, 15);
  IF v_ip_hash IS NOT NULL AND v_max_requests > 0 THEN
    IF NOT public.public_request_lock_v1('marketing_demo:' || v_ip_hash) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
    SELECT COUNT(*)
      INTO v_recent_count
      FROM public.marketing_demo_requests r
     WHERE r.ip_hash = v_ip_hash
       AND r.created_at >= (v_now - (v_window_seconds || ' seconds')::interval);

    v_recent_count := v_recent_count + (
      SELECT count(*)
        FROM public.public_tracking_access_events e
       WHERE e.action_name = 'marketing_demo'
         AND e.ip_hash = v_ip_hash
         AND e.created_at >= workflow_now() - make_interval(secs => v_window_seconds)
    );

    IF v_recent_count >= v_max_requests THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'rate_limited'));
    END IF;
  END IF;

  v_dedupe_seconds := COALESCE(NULLIF(v_policy#>>'{dedupe,window_seconds}', '')::INT, 3600);
  IF v_dedupe_seconds > 0 THEN
    IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object(
        'code', 'server_misconfigured', 'message', 'marketing_dedupe_requires_read_committed'
      ));
    END IF;

    -- The transaction retains this per-email lock through the caller's task dispatch.
    PERFORM pg_advisory_xact_lock(hashtextextended('marketing_demo_intake:' || v_email, 0));
    SELECT r.id
      INTO v_id
      FROM public.marketing_demo_requests r
     WHERE r.email = v_email
       AND r.created_at >= (v_now - (v_dedupe_seconds || ' seconds')::interval)
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 1;
    IF FOUND THEN
      IF v_ip_hash IS NOT NULL THEN
        PERFORM public.public_tracking_log_event_v1('marketing_demo', v_ip_hash, NULL, 'deduped',
          p_metadata => jsonb_build_object('request_id', v_id));
      END IF;
      RETURN jsonb_build_object('ok', TRUE, 'deduped', TRUE, 'id', v_id);
    END IF;
    v_id := gen_random_uuid();
  END IF;

  INSERT INTO public.marketing_demo_requests (
    id,
    created_at,
    email,
    company,
    volume,
    role,
    notes,
    locale,
    page_url,
    referrer,
    origin,
    marketing,
    ip_hash,
    turnstile_verified
  ) VALUES (
    v_id,
    v_now,
    v_email,
    v_company,
    NULLIF(btrim(COALESCE(p_volume, '')), ''),
    NULLIF(btrim(COALESCE(p_role, '')), ''),
    NULLIF(btrim(COALESCE(p_notes, '')), ''),
    left(NULLIF(btrim(COALESCE(p_locale, '')), ''), 35),
    left(NULLIF(btrim(COALESCE(p_page_url, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_referrer, '')), ''), 2048),
    left(NULLIF(btrim(COALESCE(p_origin, '')), ''), 2048),
    COALESCE(p_marketing, '{}'::jsonb),
    v_ip_hash,
    COALESCE(p_turnstile_verified, FALSE)
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketing_demo_request_create_v1(text, text, text, text, text, text, text, text, text, jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketing_demo_request_create_v1(text, text, text, text, text, text, text, text, text, jsonb, text, boolean) TO service_role;

COMMIT;

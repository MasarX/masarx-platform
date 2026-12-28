-- Technical logs are deleted when their period is over, and the erasure of an organization reaches the logs that stay longer.
--
-- * purge_log_retention_v1 also deletes API calls, webhook calls, alerts and provider health records after 90 days, as the retention
--   schedule says for logs. Only the list of tables changes.
-- * archive_old_partitions drops an old partition of these four logs and of the settings resolutions, and bounds its lock waits with
--   lock_timeout = 10s. Until now it moved them to the schema archive, which nothing reads. The purge has emptied the partitions of
--   the first four by then. A settings resolution stays for 12 months as before, because the list of decisions shows it.
-- * log_settings_resolution leaves out the recipient of a message reply and the content of a task, such as the contact of a sign-up.
--   The row still says which setting was chosen and why.
-- * tenant_erase_logs_v1 deletes the settings resolutions, provider health records and archived log rows of an organization.
--   tenant_lifecycle_change_v1 calls it after the other steps of an erasure.
--
-- decision_log and audit_table_changes keep their periods and their archives. Finance, usage and table audit records in the archive
-- are not touched. Partitions that are already in the archive stay there. Bodies start from the live definitions. No signature, owner
-- or grant of an existing function changes. The first purge deletes at most 50,000 rows of each table per hour.
-- Rollback: a later migration with the previous list and settings.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.purge_log_retention_v1(
  p_targets jsonb DEFAULT '[
    {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
    {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
    {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"},
    {"rel":"public.outbound_calls","ts":"completed_at","keep":"90 days"}, {"rel":"public.intake_auth_rejections","ts":"occurred_at","keep":"90 days"}, {"rel":"public.api_call_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.webhook_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.ops_alerts","ts":"created_at","keep":"90 days"}, {"rel":"public.provider_health_logs","ts":"created_at","keep":"90 days"}
  ]'::jsonb,
  p_batch integer DEFAULT 50000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $$
DECLARE
  t jsonb;
  row_tableoid oid;
  row_ctid tid;
  deleted_count bigint;
  row_deleted bigint;
  skipped_fk_count bigint;
  target_errors jsonb;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_batch must be >= 1';
  END IF;
  FOR t IN SELECT * FROM jsonb_array_elements(p_targets) LOOP
    deleted_count := 0;
    skipped_fk_count := 0;
    target_errors := '[]'::jsonb;
    BEGIN
      EXECUTE format(
        'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2)',
        (t->>'rel')::regclass, t->>'ts')
      USING t->>'keep', p_batch;
      GET DIAGNOSTICS deleted_count = ROW_COUNT;
    EXCEPTION
      WHEN foreign_key_violation THEN
        BEGIN
          FOR row_tableoid, row_ctid IN EXECUTE format(
            'SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2',
            (t->>'rel')::regclass, t->>'ts')
          USING t->>'keep', p_batch LOOP
            BEGIN
              EXECUTE format('DELETE FROM %1$s WHERE tableoid = $1 AND ctid = $2', (t->>'rel')::regclass)
              USING row_tableoid, row_ctid;
              GET DIAGNOSTICS row_deleted = ROW_COUNT;
              deleted_count := deleted_count + row_deleted;
            EXCEPTION
              WHEN foreign_key_violation THEN
                skipped_fk_count := skipped_fk_count + 1;
              WHEN OTHERS THEN
                target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
                EXIT;
            END;
          END LOOP;
        EXCEPTION
          WHEN OTHERS THEN
            target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
        END;
      WHEN OTHERS THEN
        target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
    END;
    out := out || jsonb_build_object(
      t->>'rel',
      jsonb_build_object('deleted', deleted_count, 'skipped_fk', skipped_fk_count, 'errors', target_errors));
  END LOOP;
  RETURN out;
END;
$$;

UPDATE public.partitioning_config SET retention_months = 3, config = COALESCE(config, '{}') || '{"retention_policy": "delete"}'
WHERE table_name IN ('api_call_log', 'webhook_log', 'ops_alerts', 'provider_health_logs');
UPDATE public.partitioning_config SET config = COALESCE(config, '{}') || '{"retention_policy": "delete"}' WHERE table_name = 'settings_resolution_log';

ALTER FUNCTION public.archive_old_partitions() SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.log_settings_resolution(p_organization_id uuid, p_category text, p_winning_scope_type text, p_winning_scope_id uuid, p_winning_settings_id uuid, p_winning_settings_version_id uuid, p_winning_version integer, p_scope_path jsonb DEFAULT '[]'::jsonb, p_inputs jsonb DEFAULT '{}'::jsonb, p_merge_notes jsonb DEFAULT NULL::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id UUID := gen_random_uuid();
  v_hash_parent RECORD;
  v_remainder INT;
  v_partition_base TEXT;
  v_expected_partition TEXT;
  v_missing BOOLEAN := FALSE;
BEGIN
  -- Ensure the current-month partition exists for every HASH parent (future-proof for modulus expansion).
  v_partition_base := public.generate_partition_name_range_monthly('settings_resolution_log', now());

  FOR v_hash_parent IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'settings_resolution_log'
      AND c.relkind = 'r'
    ORDER BY c.relname
  LOOP
    SELECT COALESCE(NULLIF(regexp_replace(v_hash_parent.relname, '.*_p([0-9]+)$', '\1'),''), '0')::int
      INTO v_remainder;

    v_expected_partition := v_partition_base;
    IF v_remainder > 0 THEN
      v_expected_partition := format('%s_p%s', v_expected_partition, v_remainder);
    END IF;

    IF to_regclass('public.' || v_expected_partition) IS NULL THEN
      v_missing := TRUE;
      EXIT;
    END IF;
  END LOOP;

  IF v_missing THEN
    PERFORM public.create_next_partitions();
  END IF;

  INSERT INTO public.settings_resolution_log(
    id, organization_id, category, scope_path,
    winning_scope_type, winning_scope_id,
    winning_settings_id, winning_settings_version_id, winning_version,
    merge_notes, inputs, resolved_at, created_at
  ) VALUES (
    v_id, p_organization_id, p_category, COALESCE(p_scope_path, '[]'::jsonb),
    p_winning_scope_type, p_winning_scope_id,
    p_winning_settings_id, p_winning_settings_version_id, p_winning_version,
    p_merge_notes,
    -- The recipient of a reply and the content for a task play no part in the choice of a setting, so this log does not keep them.
    CASE WHEN jsonb_typeof(p_inputs) = 'object' THEN (p_inputs - 'recipient') #- '{context,binding_payload}' ELSE p_inputs END,
    now(), now()
  );

  RETURN v_id;
END;
$function$;

CREATE FUNCTION public.tenant_erase_logs_v1(p_organization_id uuid, p_batch integer DEFAULT 5000)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_table regclass;
  v_count integer;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_batch must be >= 1' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organization_lifecycle WHERE organization_id = p_organization_id AND status = 'closed') THEN
    RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023';
  END IF;
  FOR v_table IN
    SELECT 'public.settings_resolution_log'::regclass
    UNION ALL SELECT 'public.provider_health_logs'::regclass
    -- An archived partition keeps the name of its table in front.
    UNION ALL SELECT c.oid::regclass FROM pg_class c
      WHERE c.relnamespace = to_regnamespace('archive') AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM public.partitioning_config p WHERE starts_with(c.relname, p.table_name || '_') AND p.table_name NOT IN ('finance_events', 'usage_events', 'audit_table_changes'))
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)
  LOOP
    LOOP
      -- The caller repeats an erasure that is not done.
      IF clock_timestamp() - v_started > interval '3 seconds' THEN
        RETURN FALSE;
      END IF;
      IF v_table = 'public.provider_health_logs'::regclass
         OR (EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = v_table AND c.relnamespace = to_regnamespace('archive') AND starts_with(c.relname, 'provider_health_logs_'))
             AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = v_table AND a.attname = 'provider_id' AND NOT a.attisdropped)) THEN
        EXECUTE format(
          'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE organization_id = $1 OR (organization_id IS NULL AND provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = $1)) LIMIT $2)',
          v_table)
          USING p_organization_id, p_batch;
      ELSE
        EXECUTE format('DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE organization_id = $1 LIMIT $2)', v_table)
          USING p_organization_id, p_batch;
      END IF;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      EXIT WHEN v_count < p_batch;
    END LOOP;
  END LOOP;
  RETURN TRUE;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_erase_logs_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_erase_logs_v1(uuid, integer) TO postgres;
COMMENT ON FUNCTION public.tenant_erase_logs_v1(uuid, integer) IS
  'Deletes the settings resolutions, provider health records and archived log rows of a closed organization. FALSE means: call again.';

CREATE OR REPLACE FUNCTION public.tenant_lifecycle_change_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_action text := p_args ->> 'action';
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_staff boolean := COALESCE(public.is_platform_user(), FALSE);
  v_name text;
  v_before public.organization_lifecycle;
  v_status text;
  v_scheduled timestamptz;
  v_done boolean := TRUE;
BEGIN
  IF v_staff THEN
    PERFORM public.assert_platform_staff_v1('organizations.write');
    IF v_org IS NOT DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
    END IF;
  ELSE
    -- A customer may only plan or withdraw the closure of its own organization.
    IF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM v_org
       OR COALESCE(v_action, '') NOT IN ('schedule_closure', 'cancel_closure') THEN
      RAISE EXCEPTION 'platform_staff_required: organizations.write' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The organization row serializes changes, also before a lifecycle row exists.
  SELECT o.name INTO v_name FROM public.organizations o
  WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_before FROM public.organization_lifecycle WHERE organization_id = v_org;
  v_status := COALESCE(v_before.status, 'active');
  v_scheduled := v_before.closure_scheduled_for;

  IF v_action IS NULL OR v_action = 'support_access'
     OR NOT (v_action = ANY (public.tenant_allowed_actions_v1(v_status, v_scheduled))) THEN
    RAISE EXCEPTION 'tenant_action_not_allowed' USING ERRCODE = '22023',
      DETAIL = format('%s is not possible while the tenant is %s', COALESCE(v_action, 'This action'), v_status);
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF (v_action IN ('close', 'erase') OR (v_action = 'schedule_closure' AND NOT v_staff))
     AND btrim(COALESCE(p_args ->> 'confirm_name', '')) IS DISTINCT FROM btrim(v_name) THEN
    RAISE EXCEPTION 'confirm_name_mismatch' USING ERRCODE = '22023';
  END IF;

  CASE v_action
    WHEN 'suspend' THEN v_status := 'suspended';
    WHEN 'reactivate' THEN v_status := CASE WHEN v_scheduled IS NULL THEN 'active' ELSE 'closing' END;
    WHEN 'schedule_closure' THEN
      v_scheduled := statement_timestamp() + make_interval(days => public.tenant_lifecycle_policy_v1('closure_notice_days'));
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'closing' END;
    WHEN 'cancel_closure' THEN
      v_scheduled := NULL;
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'active' END;
    WHEN 'close' THEN v_status := 'closed';
    WHEN 'erase' THEN
      v_done := public.tenant_erase_batch_v1(v_org);
      IF v_done THEN v_done := public.tenant_erase_logs_v1(v_org); END IF;
      IF v_done THEN v_status := 'erased'; END IF;
  END CASE;

  IF v_done THEN
    INSERT INTO public.organization_lifecycle (organization_id, status, reason, closure_scheduled_for, changed_by)
    VALUES (v_org, v_status, v_reason, v_scheduled, v_actor)
    ON CONFLICT (organization_id) DO UPDATE
    SET status = EXCLUDED.status, reason = EXCLUDED.reason, closure_scheduled_for = EXCLUDED.closure_scheduled_for,
        changed_by = EXCLUDED.changed_by, changed_at = statement_timestamp();
    IF v_status IN ('closed', 'erased') THEN
      UPDATE public.tenant_support_sessions SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
      WHERE organization_id = v_org AND ended_at IS NULL;
    END IF;
    PERFORM public.log_decision(v_org, 'tenant_lifecycle', 'organization', v_org, v_action, v_status,
      'tenant_lifecycle_change_v1', public.current_correlation_id(),
      jsonb_build_object('actor_user_id', v_actor, 'from', COALESCE(v_before.status, 'active'), 'closure_scheduled_for', v_scheduled),
      v_reason);
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'organization_id', v_org, 'action', v_action,
    'lifecycle_status', v_status, 'closure_scheduled_for', v_scheduled, 'done', v_done,
    -- While an erasure is not done: the files to delete before the next call.
    'files', CASE WHEN v_done THEN NULL ELSE (SELECT l.erase_files FROM public.organization_lifecycle l WHERE l.organization_id = v_org) END);
END;
$function$;

COMMIT;

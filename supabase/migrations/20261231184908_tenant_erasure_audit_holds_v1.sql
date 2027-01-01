BEGIN;
SET LOCAL lock_timeout = '10s';

-- Replace only the shared private guard on top of the relational erasure API.
SELECT 'public.tenant_assert_erasure_unheld_v1(uuid)'::regprocedure,
       'public.retention_legal_holds'::regclass,
       'public.retention_is_held_v1(text,uuid,uuid,timestamptz)'::regprocedure;

CREATE OR REPLACE FUNCTION public.tenant_assert_erasure_unheld_v1(p_org uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp SET quote_all_identifiers TO off AS $guard$
DECLARE
  steps text[][];
  s text[];
  held boolean;
  check_at timestamptz;
  roots text[];
  active_ids uuid[];
BEGIN
  IF EXISTS (SELECT FROM public.organization_lifecycle WHERE organization_id = p_org AND erase_reconciliation_required) THEN
    RAISE EXCEPTION 'tenant_address_reconciliation_required' USING ERRCODE = '55000';
  END IF;
  IF to_regclass('public.retention_legal_holds') IS NULL OR
     to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'tenant_erasure_preflight_unavailable' USING ERRCODE = '55000';
  END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'tenant_erasure_requires_current_snapshot' USING ERRCODE = '55000';
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  check_at := clock_timestamp();
  -- The helper checks a key, not a single row. An active global hold can
  -- match a released scoped one. Only carry forward IDs whose own interval
  -- includes the statement start or the fresh instant after taking the lock.
  SELECT bool_or(h.organization_id = p_org OR (h.relation_name IN ('public.organizations', 'public.organization_lifecycle')
           AND h.record_id = p_org)),
         array_agg(DISTINCT coalesce(pg_partition_root(to_regclass(h.relation_name))::text, h.relation_name)),
         array_agg(h.id)
    INTO held, roots, active_ids
    FROM public.retention_legal_holds h
    WHERE EXISTS (
      SELECT FROM (VALUES (statement_timestamp()), (check_at)) sample(at_time)
      WHERE sample.at_time >= h.starts_at
        AND sample.at_time < coalesce(least(h.ends_at, h.released_at), 'infinity'::timestamptz)
    )
    AND public.retention_is_held_v1(h.relation_name, h.record_id, coalesce(h.organization_id, p_org), check_at) IS NOT FALSE;
  IF active_ids IS NULL THEN RETURN; END IF;
  IF held THEN RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000'; END IF;
  steps := public.tenant_erasure_steps_v1() || public.tenant_erasure_log_steps_v1();
  steps := steps || ARRAY[['vault.secrets','t.id IN (SELECT credentials_vault_id FROM public.integration_connections WHERE organization_id = $1
      UNION SELECT credentials_vault_id FROM public.provider_auth_configs WHERE owner_organization_id = $1 OR
        owner_organization_id IS NULL AND provider_id IN (SELECT id FROM public.providers WHERE organization_id = $1))','']];
  IF to_regclass('public.tenant_support_access_requests') IS NOT NULL THEN
    steps := steps || ARRAY[['public.tenant_support_access_requests','t.organization_id = $1','']];
  END IF;
  FOREACH s SLICE 1 IN ARRAY steps LOOP
    IF s[1] = 'public.audit_table_changes' THEN
      -- Only the audit row's own ID can be tied to a known root or leaf.
      -- A captured source may have moved without history. Join its UUID
      -- across relations in scope, without serializing whole audit rows.
      EXECUTE format($audit$
        SELECT EXISTS (
          SELECT FROM public.audit_table_changes t
          CROSS JOIN LATERAL (VALUES
            (t.id, false),
            (CASE WHEN pg_input_is_valid(t.pk->>'id', 'uuid') THEN (t.pk->>'id')::uuid END, true)
          ) k(record_id, is_source)
          JOIN public.retention_legal_holds h ON h.record_id = k.record_id
          WHERE h.id = ANY($2) AND (%s)
            AND (h.organization_id IS NULL OR t.organization_id IS NULL
              OR t.organization_id IN (h.organization_id, '00000000-0000-0000-0000-000000000000'))
            AND (k.is_source OR h.relation_name IN ($3, t.tableoid::regclass::text))
        )
      $audit$, s[2]) INTO held USING p_org, active_ids, s[1];
    ELSE
      CONTINUE WHEN NOT starts_with(s[1],'archive.') AND NOT s[1] = ANY(roots);
      EXECUTE format('SELECT EXISTS (SELECT FROM public.retention_legal_holds h WHERE h.id = ANY($2)
        AND EXISTS (SELECT FROM %s t WHERE (%s)
          AND (h.organization_id IS NULL OR to_jsonb(t)->>''organization_id'' IS NULL
            OR to_jsonb(t)->>''organization_id'' IN (h.organization_id::text, ''00000000-0000-0000-0000-000000000000''))
          AND (h.relation_name IN ($3, $4, t.tableoid::regclass::text) OR ($4 IS NOT NULL AND EXISTS (
            SELECT FROM public.archiving_history a WHERE a.action = ''archive'' AND a.outcome = ''success''
              AND ''archive.'' || a.partition_name = $3 AND ''public.'' || a.partition_name = h.relation_name)))
          AND %s))',
        s[1], s[2],
        CASE WHEN s[3] LIKE 'ALL %' THEN 'h.record_id::text IN (SELECT value FROM jsonb_each_text(to_jsonb(t)))'
             WHEN starts_with(s[1], 'archive.') THEN 'to_jsonb(t)->>''id'' = h.record_id::text'
             ELSE 't.id = h.record_id' END)
        INTO held USING p_org, active_ids, s[1], CASE WHEN starts_with(s[1], 'archive.') THEN s[3] END;
    END IF;
    IF held THEN RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000'; END IF;
  END LOOP;
END;
$guard$;
REVOKE ALL ON FUNCTION public.tenant_assert_erasure_unheld_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

-- pgTAP: OPS-04 tenant-aware outbound and webhook queue contracts.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
SELECT plan(12);

SELECT has_column('public', 'outbound_calls', 'organization_id', 'outbound_calls has materialized organization_id');
SELECT has_column('public', 'webhook_inbox', 'organization_id', 'webhook_inbox has materialized organization_id');
SELECT ok(
  (SELECT is_nullable = 'YES'
   FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'outbound_calls'
     AND column_name = 'organization_id'),
  'outbound_calls organization_id remains nullable for additive rollout'
);
SELECT ok(
  (SELECT is_nullable = 'YES'
   FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'webhook_inbox'
     AND column_name = 'organization_id'),
  'webhook_inbox organization_id remains nullable for additive rollout'
);
SELECT has_index('public', 'outbound_calls', 'outbound_calls_tenant_queue_idx', 'outbound queue tenant index exists');
SELECT has_index('public', 'webhook_inbox', 'webhook_inbox_tenant_queue_idx', 'webhook queue tenant index exists');
SELECT ok(
  (SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'outbound_calls'
      AND indexname = 'outbound_calls_tenant_queue_idx')
    LIKE '%(organization_id, status, scheduled_at, priority DESC)%',
  'outbound queue index starts with tenant and queue ordering columns'
);
SELECT ok(
  (SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'webhook_inbox'
      AND indexname = 'webhook_inbox_tenant_queue_idx')
    LIKE '%(organization_id, processing_status, created_at, id)%',
  'webhook queue index starts with tenant and queue ordering columns'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.outbound_calls oc
    JOIN public.organizations organization_target
      ON organization_target.id = oc.target_id
    WHERE oc.target_type = 'organization' AND oc.organization_id IS NULL
  ),
  'resolvable organization-target rows were backfilled while unresolved history was preserved'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.webhook_inbox wi
    JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE wi.organization_id IS NULL AND ws.organization_id IS NOT NULL
  ),
  'resolvable webhook rows were backfilled while unresolved history was preserved'
);

DO $$
DECLARE
  v_org UUID := '00000000-0000-0000-0000-00000095b001';
  v_other_org UUID := '00000000-0000-0000-0000-00000095b002';
  v_provider UUID := '00000000-0000-0000-0000-00000095b003';
  v_mapping UUID := '00000000-0000-0000-0000-00000095b004';
  v_source UUID := '00000000-0000-0000-0000-00000095b005';
  v_outbound UUID := '00000000-0000-0000-0000-00000095b006';
  v_inbox UUID := '00000000-0000-0000-0000-00000095b007';
  v_org_outbound UUID := '00000000-0000-0000-0000-00000095b008';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org, 'W95 Queue Org', 'w95-queue-org'),
    (v_other_org, 'W95 Other Org', 'w95-other-org')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.providers (id, organization_id, name, provider_type)
  VALUES (v_provider, v_org, 'W95 Provider', 'http')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config)
  VALUES (v_mapping, 'webhook_inbound', 'w95-queue', '{}'::jsonb)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.webhook_sources (
    id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id
  )
  VALUES (v_source, v_org, 'w95-queue-source', 'W95 Source', 'generic', 'w95-queue-token', v_mapping)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, method, url, status, priority, scheduled_at
  )
  VALUES (v_outbound, 'provider_api', 'provider', v_provider, 'GET', 'https://example.test/w95', 'pending', 10, now())
  ON CONFLICT (id) DO UPDATE SET organization_id = NULL;

  INSERT INTO public.webhook_inbox (
    id, webhook_source_id, provider_type, raw_payload, processing_status, correlation_id
  )
  VALUES (v_inbox, v_source, 'generic', '{}'::jsonb, 'pending', gen_random_uuid())
  ON CONFLICT (id) DO UPDATE SET organization_id = NULL;

  IF (SELECT organization_id FROM public.outbound_calls WHERE id = v_outbound) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'outbound trigger did not materialize tenant';
  END IF;
  IF (SELECT organization_id FROM public.webhook_inbox WHERE id = v_inbox) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'webhook trigger did not materialize tenant';
  END IF;

  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, method, url, status, priority, scheduled_at
  )
  VALUES (v_org_outbound, 'provider_api', 'organization', v_org, 'GET', 'https://example.test/w95', 'pending', 10, now())
  ON CONFLICT (id) DO UPDATE SET organization_id = NULL;

  IF (SELECT organization_id FROM public.outbound_calls WHERE id = v_org_outbound) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'organization target trigger did not materialize tenant';
  END IF;

  BEGIN
    INSERT INTO public.outbound_calls (
      call_type, target_type, target_id, method, url, context
    )
    VALUES (
      'provider_api', 'provider', v_provider, 'GET', 'https://example.test/w95',
      jsonb_build_object('organization_id', v_other_org)
    );
    RAISE EXCEPTION 'outbound cross-tenant write unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23514' THEN NULL;
  END;

  BEGIN
    INSERT INTO public.outbound_calls (
      call_type, target_type, target_id, method, url
    )
    VALUES (
      'provider_api', 'provider', '00000000-0000-0000-0000-00000095b099', 'GET', 'https://example.test/w95'
    );
    RAISE EXCEPTION 'outbound unknown tenant write unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23503' THEN NULL;
  END;

  BEGIN
    INSERT INTO public.outbound_calls (
      call_type, target_type, target_id, method, url
    )
    VALUES (
      'provider_api', 'organization', '00000000-0000-0000-0000-00000095b099', 'GET', 'https://example.test/w95'
    );
    RAISE EXCEPTION 'organization target with unknown tenant unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23503' THEN NULL;
  END;

  BEGIN
    INSERT INTO public.webhook_inbox (
      webhook_source_id, organization_id, provider_type, raw_payload, correlation_id
    )
    VALUES (v_source, v_other_org, 'generic', '{}'::jsonb, gen_random_uuid());
    RAISE EXCEPTION 'webhook cross-tenant write unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23514' THEN NULL;
  END;

  EXECUTE 'SET LOCAL session_replication_role = replica';
  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, method, url, status, priority, scheduled_at
  )
  VALUES ('00000000-0000-0000-0000-00000095b009', 'provider_api', 'provider',
          '00000000-0000-0000-0000-00000095b099', 'GET', 'https://example.test/w95', 'pending', 10, now());
  EXECUTE 'SET LOCAL session_replication_role = origin';

  BEGIN
    UPDATE public.outbound_calls
    SET status = 'completed'
    WHERE id = '00000000-0000-0000-0000-00000095b009';
    RAISE EXCEPTION 'unresolved historical outbound update unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '23503' THEN NULL;
  END;

  EXECUTE 'RESET ROLE';
END;
$$;

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.outbound_calls'::regclass
      AND conname = 'outbound_calls_organization_fk'
  ),
  'outbound queue migration does not add a foreign key constraint'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.webhook_inbox'::regclass
      AND conname = 'webhook_inbox_organization_fk'
  ),
  'webhook queue migration does not add a foreign key constraint'
);
SELECT * FROM finish();
ROLLBACK;

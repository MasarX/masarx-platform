-- Repair ACC-06 enterprise identity relation privileges and audit contracts.
-- ui_list_resource_v1 is SECURITY DEFINER owned by ui_rpc_executor. Its
-- security-invoker directory views therefore require executor SELECT on both
-- views and every base table reached by those views.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261230102016_enterprise_identity_executor_contracts_v1'));

REVOKE ALL ON TABLE
  public.enterprise_verified_domains,
  public.enterprise_identity_connections,
  public.v_verified_domain_directory,
  public.v_enterprise_identity_connection_directory
FROM ui_rpc_executor;
GRANT SELECT ON TABLE
  public.enterprise_verified_domains,
  public.enterprise_identity_connections,
  public.v_verified_domain_directory,
  public.v_enterprise_identity_connection_directory
TO ui_rpc_executor;

INSERT INTO public.table_contracts (
  table_schema,
  table_name,
  created_at_required,
  updated_at_required,
  audit_enabled,
  notes
)
VALUES
  (
    'public',
    'enterprise_verified_domains',
    TRUE,
    TRUE,
    TRUE,
    'Tenant-scoped verified-domain evidence registry. Audit digests and verifier references are redacted.'
  ),
  (
    'public',
    'enterprise_identity_connections',
    TRUE,
    TRUE,
    TRUE,
    'Tenant-scoped SAML/OIDC connection registry. Vault references are redacted from audit payloads.'
  )
ON CONFLICT (table_schema, table_name) DO UPDATE
SET created_at_required = EXCLUDED.created_at_required,
    updated_at_required = EXCLUDED.updated_at_required,
    audit_enabled = EXCLUDED.audit_enabled,
    notes = EXCLUDED.notes,
    updated_at = now();

INSERT INTO public.audit_redaction_rules (
  table_schema,
  table_name,
  mode,
  columns,
  redaction_token
)
VALUES
  (
    'public',
    'enterprise_verified_domains',
    'denylist',
    ARRAY['challenge_digest', 'evidence_digest', 'verifier_reference']::TEXT[],
    '[REDACTED]'
  ),
  (
    'public',
    'enterprise_identity_connections',
    'denylist',
    ARRAY['secret_ref']::TEXT[],
    '[REDACTED]'
  )
ON CONFLICT (table_schema, table_name) DO UPDATE
SET mode = EXCLUDED.mode,
    columns = EXCLUDED.columns,
    redaction_token = EXCLUDED.redaction_token,
    updated_at = now();

SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

-- Record only the four new SELECTs, retaining the original rollback delta.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  SELECT jsonb_agg(jsonb_build_object('object_kind', 'relation', 'object_id', relation::regclass::oid,
      'privilege', 'SELECT', 'column_name', NULL) ORDER BY relation::regclass::oid)
    INTO v_added
  FROM unnest(ARRAY['public.enterprise_verified_domains', 'public.enterprise_identity_connections',
                    'public.v_verified_domain_directory', 'public.v_enterprise_identity_connection_directory']) relation;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('enterprise_identity_registry_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the enterprise identity reads';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;

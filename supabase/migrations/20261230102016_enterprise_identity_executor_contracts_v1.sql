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

COMMIT;

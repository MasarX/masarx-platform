-- ACC-06 part 1: verified organization domains and Enterprise SSO metadata.
-- DNS/HTTP challenge values are never persisted. Workers record only evidence
-- fingerprints and redacted verification metadata after an external check.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261230102006_enterprise_identity_registry_v1'));

CREATE TABLE public.enterprise_verified_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  verification_method TEXT NOT NULL CHECK (verification_method IN ('dns_txt', 'http_well_known')),
  challenge_digest TEXT NOT NULL CHECK (challenge_digest ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed', 'revoked')),
  evidence_digest TEXT CHECK (evidence_digest IS NULL OR evidence_digest ~ '^[0-9a-f]{64}$'),
  evidence_observed_at TIMESTAMPTZ,
  evidence_dns_name TEXT,
  evidence_http_url TEXT,
  evidence_http_status INTEGER CHECK (evidence_http_status IS NULL OR evidence_http_status BETWEEN 100 AND 599),
  evidence_tls_valid BOOLEAN,
  CONSTRAINT enterprise_verified_domains_dns_name_ck CHECK (evidence_dns_name IS NULL OR evidence_dns_name ~ '^[A-Za-z0-9_.-]+$'),
  CONSTRAINT enterprise_verified_domains_http_url_ck CHECK (evidence_http_url IS NULL OR evidence_http_url ~ '^https://[^[:space:]]+$'),
  verifier_reference TEXT,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_verified_domains_domain_ck CHECK (domain = lower(domain) AND domain ~ '^[a-z0-9-]+([.][a-z0-9-]+)+$'),
  CONSTRAINT enterprise_verified_domains_evidence_ck CHECK (
    (verification_method = 'dns_txt' AND evidence_http_url IS NULL)
    OR (verification_method = 'http_well_known' AND evidence_dns_name IS NULL)
  ),
  CONSTRAINT enterprise_verified_domains_verified_ck CHECK (
    status <> 'verified' OR (verified_at IS NOT NULL AND evidence_digest IS NOT NULL AND evidence_observed_at IS NOT NULL
      AND ((verification_method = 'dns_txt' AND evidence_dns_name IS NOT NULL)
        OR (verification_method = 'http_well_known' AND evidence_http_url IS NOT NULL
            AND evidence_http_status BETWEEN 200 AND 299 AND evidence_tls_valid IS TRUE)))
  ),
  UNIQUE (organization_id, domain),
  UNIQUE (organization_id, id)
);
CREATE INDEX enterprise_verified_domains_org_status_idx
  ON public.enterprise_verified_domains (organization_id, status, updated_at DESC);

CREATE TABLE public.enterprise_identity_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  verified_domain_id UUID,
  display_name TEXT NOT NULL CHECK (btrim(display_name) <> '' AND length(display_name) <= 160),
  protocol TEXT NOT NULL CHECK (protocol IN ('saml_2_0', 'oidc')),
  issuer_url TEXT NOT NULL CHECK (issuer_url ~ '^https://[^[:space:]]+$'),
  metadata_url TEXT CHECK (metadata_url IS NULL OR metadata_url ~ '^https://[^[:space:]]+$'),
  entity_id TEXT CHECK (entity_id IS NULL OR length(entity_id) <= 500),
  client_id TEXT CHECK (client_id IS NULL OR length(client_id) <= 500),
  redirect_uri TEXT CHECK (redirect_uri IS NULL OR redirect_uri ~ '^https://[^[:space:]]+$'),
  secret_ref TEXT CHECK (secret_ref IS NULL OR secret_ref ~ '^vault://[A-Za-z0-9_./-]+$'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'disabled', 'error')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_identity_connections_domain_fk FOREIGN KEY (organization_id, verified_domain_id)
    REFERENCES public.enterprise_verified_domains (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT enterprise_identity_connections_protocol_ck CHECK (
    (protocol = 'saml_2_0' AND (metadata_url IS NOT NULL OR entity_id IS NOT NULL))
    OR (protocol = 'oidc' AND client_id IS NOT NULL)
  ),
  UNIQUE (organization_id, display_name)
);
CREATE INDEX enterprise_identity_connections_org_status_idx
  ON public.enterprise_identity_connections (organization_id, status, updated_at DESC);
CREATE INDEX enterprise_identity_connections_domain_idx
  ON public.enterprise_identity_connections (verified_domain_id);

CREATE OR REPLACE FUNCTION public.enterprise_identity_set_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.enterprise_identity_set_updated_at_v1() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER enterprise_verified_domains_updated_at_v1
  BEFORE UPDATE ON public.enterprise_verified_domains
  FOR EACH ROW EXECUTE FUNCTION public.enterprise_identity_set_updated_at_v1();
CREATE TRIGGER enterprise_identity_connections_updated_at_v1
  BEFORE UPDATE ON public.enterprise_identity_connections
  FOR EACH ROW EXECUTE FUNCTION public.enterprise_identity_set_updated_at_v1();

ALTER TABLE public.enterprise_verified_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_identity_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY enterprise_verified_domains_select_v1
  ON public.enterprise_verified_domains FOR SELECT TO authenticated, ui_rpc_executor
  USING ((public.is_platform_user() OR organization_id = public.current_user_org_id())
         AND public.user_has_capability_v1('settings.read'));
CREATE POLICY enterprise_verified_domains_write_v1
  ON public.enterprise_verified_domains FOR INSERT TO authenticated, ui_rpc_executor
  WITH CHECK (organization_id = public.current_user_org_id()
              AND public.user_has_capability_v1('organizations.write'));
CREATE POLICY enterprise_verified_domains_update_v1
  ON public.enterprise_verified_domains FOR UPDATE TO authenticated, ui_rpc_executor
  USING (organization_id = public.current_user_org_id()
         AND public.user_has_capability_v1('organizations.write'))
  WITH CHECK (organization_id = public.current_user_org_id()
              AND public.user_has_capability_v1('organizations.write'));
CREATE POLICY enterprise_verified_domains_delete_v1
  ON public.enterprise_verified_domains FOR DELETE TO authenticated, ui_rpc_executor
  USING (organization_id = public.current_user_org_id()
         AND public.user_has_capability_v1('organizations.write'));

CREATE POLICY enterprise_identity_connections_select_v1
  ON public.enterprise_identity_connections FOR SELECT TO authenticated, ui_rpc_executor
  USING ((public.is_platform_user() OR organization_id = public.current_user_org_id())
         AND public.user_has_capability_v1('settings.read'));
CREATE POLICY enterprise_identity_connections_write_v1
  ON public.enterprise_identity_connections FOR INSERT TO authenticated, ui_rpc_executor
  WITH CHECK (organization_id = public.current_user_org_id()
              AND public.user_has_capability_v1('organizations.write'));
CREATE POLICY enterprise_identity_connections_update_v1
  ON public.enterprise_identity_connections FOR UPDATE TO authenticated, ui_rpc_executor
  USING (organization_id = public.current_user_org_id()
         AND public.user_has_capability_v1('organizations.write'))
  WITH CHECK (organization_id = public.current_user_org_id()
              AND public.user_has_capability_v1('organizations.write'));
CREATE POLICY enterprise_identity_connections_delete_v1
  ON public.enterprise_identity_connections FOR DELETE TO authenticated, ui_rpc_executor
  USING (organization_id = public.current_user_org_id()
         AND public.user_has_capability_v1('organizations.write'));

CREATE POLICY enterprise_verified_domains_service_v1
  ON public.enterprise_verified_domains FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_identity_connections_service_v1
  ON public.enterprise_identity_connections FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.enterprise_verified_domains, public.enterprise_identity_connections FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, organization_id, domain, verification_method, status, evidence_observed_at, evidence_dns_name, evidence_http_url, evidence_http_status, evidence_tls_valid, verifier_reference, verified_at, created_at, updated_at)
  ON TABLE public.enterprise_verified_domains TO authenticated;
GRANT SELECT (id, organization_id, verified_domain_id, display_name, protocol, issuer_url, metadata_url, entity_id, client_id, status, enabled, last_checked_at, created_at, updated_at)
  ON TABLE public.enterprise_identity_connections TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.enterprise_verified_domains, public.enterprise_identity_connections TO service_role;

-- Redacted projections are the only Console/browser-facing contract. In particular,
-- challenge_digest and secret_ref never leave the database.
CREATE OR REPLACE VIEW public.v_verified_domain_directory
  WITH (security_invoker = true) AS
SELECT id, organization_id, domain, verification_method, status,
       evidence_observed_at, evidence_dns_name, evidence_http_url,
       evidence_http_status, evidence_tls_valid, verifier_reference,
       verified_at, created_at, updated_at
  FROM public.enterprise_verified_domains;

CREATE OR REPLACE VIEW public.v_enterprise_identity_connection_directory
  WITH (security_invoker = true) AS
SELECT c.id, c.organization_id, c.verified_domain_id, c.display_name,
       c.protocol, c.issuer_url, c.metadata_url, c.entity_id, c.client_id,
       c.status, c.enabled, (c.secret_ref IS NOT NULL) AS has_secret,
       c.last_checked_at, c.created_at, c.updated_at,
       d.domain AS verified_domain
  FROM public.enterprise_identity_connections c
  LEFT JOIN public.enterprise_verified_domains d ON d.id = c.verified_domain_id;

REVOKE ALL ON public.v_verified_domain_directory, public.v_enterprise_identity_connection_directory FROM PUBLIC, anon;
GRANT SELECT ON public.v_verified_domain_directory, public.v_enterprise_identity_connection_directory TO authenticated, service_role;

-- Register the two projections in the existing row-driven Console read registry.
DO $registry$
DECLARE
  rec RECORD;
  next_value JSONB;
  additions CONSTANT JSONB := jsonb_build_array(
    jsonb_build_object('key', 'verified_domains', 'relation', 'public.v_verified_domain_directory',
      'id_column', 'id', 'capability_read', 'settings.read',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'columns', jsonb_build_array(
        jsonb_build_object('key','domain','label','Domain','sortable',true),
        jsonb_build_object('key','verification_method','label','Method','filterable',true),
        jsonb_build_object('key','status','label','Status','filterable',true),
        jsonb_build_object('key','verified_at','label','Verified','format','datetime'))),
    jsonb_build_object('key', 'enterprise_identity_connections', 'relation', 'public.v_enterprise_identity_connection_directory',
      'id_column', 'id', 'capability_read', 'settings.read',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'columns', jsonb_build_array(
        jsonb_build_object('key','display_name','label','Name','sortable',true),
        jsonb_build_object('key','protocol','label','Protocol','filterable',true),
        jsonb_build_object('key','verified_domain','label','Domain','sortable',true),
        jsonb_build_object('key','status','label','Status','filterable',true),
        jsonb_build_object('key','enabled','label','Enabled')))
  );
BEGIN
  FOR rec IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry'
     FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_set(rec.value, '{resources}', rec.value->'resources' ||
      COALESCE((SELECT jsonb_agg(a) FROM jsonb_array_elements(additions) a
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(rec.value->'resources','[]'::jsonb)) r
                          WHERE r->>'key' = a->>'key')), '[]'::jsonb))
      INTO next_value;
    IF next_value IS DISTINCT FROM rec.value THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', rec.scope_type, rec.scope_id,
        next_value, rec.schema_version, 'Register ACC-06 verified domains and Enterprise SSO projections');
    END IF;
  END LOOP;
END;
$registry$;
DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';

COMMENT ON TABLE public.enterprise_verified_domains IS
  'Tenant-scoped DNS TXT or HTTP well-known verification state. Raw challenges and response bodies are never stored.';
COMMENT ON TABLE public.enterprise_identity_connections IS
  'Tenant-scoped SAML 2.0/OIDC IdP metadata. Secrets live in Vault and are referenced only by secret_ref.';
COMMIT;

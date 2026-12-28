-- pgTAP: a webhook or a workflow step uses a mapping only when it is shared or belongs to its own organization. Each
-- path gets the mapping of its own organization, a shared one and one of another organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(32);

CREATE TEMP TABLE mlo(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO mlo(key) SELECT unnest(ARRAY['org_own', 'org_other', 'client', 'sender', 'source', 'source_map', 'template', 'own', 'shared', 'other', 'inbox_own', 'inbox_other', 'source_other', 'source_other_map']);
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM mlo WHERE key = $1 $$;
INSERT INTO organizations(id, name, slug) SELECT id, 'Mapping ' || key, 'mlo-' || id FROM mlo WHERE key LIKE 'org\_%';
INSERT INTO clients(id, organization_id, name, slug, status) VALUES (pg_temp.i('client'), pg_temp.i('org_own'), 'Mapping client', 'mlo-' || pg_temp.i('client'), 'active');
INSERT INTO senders(id, client_id, name, status) VALUES (pg_temp.i('sender'), pg_temp.i('client'), 'Mapping sender', 'active');
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id)
VALUES (pg_temp.i('template'), 'mlo ' || pg_temp.i('template'), 1, 'active', 'tenant', pg_temp.i('org_own'));
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT pg_temp.i(k), CASE k WHEN 'own' THEN pg_temp.i('org_own') WHEN 'other' THEN pg_temp.i('org_other') END, 'webhook_inbound', 'mlo-' || pg_temp.i(k),
  jsonb_build_object('context_patch', jsonb_build_object('found', k), 'body', jsonb_build_object('found', k))
  FROM unnest(ARRAY['own', 'shared', 'other']) k;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
VALUES (pg_temp.i('source_map'), pg_temp.i('org_own'), 'webhook_inbound', 'mlo-' || pg_temp.i('source_map'), '{"target":"custom.event"}');
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token_hash, sender_id, mapping_config_id, enabled)
VALUES (pg_temp.i('source'), pg_temp.i('org_own'), 'mlo-' || pg_temp.i('source'), 'Mapping source', 'generic',
  extensions.crypt('mlo-' || pg_temp.i('source'), extensions.gen_salt('bf')), pg_temp.i('sender'), pg_temp.i('source_map'), true);

INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
VALUES (pg_temp.i('source_other_map'), pg_temp.i('org_other'), 'webhook_inbound', 'mlo-' || pg_temp.i('source_other_map'), '{"target":"custom.event"}');
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token_hash, mapping_config_id, enabled)
VALUES (pg_temp.i('source_other'), pg_temp.i('org_other'), 'mlo-' || pg_temp.i('source_other'), 'Other source', 'generic', md5(random()::text), pg_temp.i('source_other_map'), true);
SELECT insert_webhook_inbox_record(pg_temp.i('inbox_' || k), pg_temp.i(src), 'generic', '{"note":"received"}', '{}', 'in_progress', gen_random_uuid(), 'mlo-' || k)
  FROM (VALUES ('own', 'source'), ('other', 'source_other')) v(k, src);

CREATE FUNCTION pg_temp.answer(p_path text, p_mapping text, p_inbox text DEFAULT 'inbox_own', p_org text DEFAULT 'org_own') RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_run public.workflow_runs; v_step public.workflow_run_steps; v_payload jsonb := jsonb_build_object('event', jsonb_build_object('id', gen_random_uuid(), 'type', 'custom.event'));
BEGIN
  v_run.id := gen_random_uuid(); v_run.workflow_template_id := pg_temp.i('template');
  v_run.context := jsonb_strip_nulls(jsonb_build_object('organization_id', pg_temp.i(p_org))) || jsonb_build_object('response_mapping_id', pg_temp.i(p_mapping), 'webhook_id', pg_temp.i(p_inbox));
  v_step.id := gen_random_uuid(); v_step.workflow_run_id := v_run.id;
  v_step.metadata := jsonb_build_object('mapping_config_id', pg_temp.i(p_mapping));
  CASE p_path
    WHEN 'webhook acknowledgement' THEN
      PERFORM public.upsert_webhook_ingest_policy('source', pg_temp.i('source'), jsonb_build_object('version', 1,
        'ack', jsonb_build_object('mode', 'accepted_async', 'status_code', 202, 'response_mapping_id', pg_temp.i(p_mapping)),
        'workflow', jsonb_build_object('template_id', pg_temp.i('template'), 'intent', 'custom.event')));
      RETURN public.workflow_intake_webhook_core_v1('mlo-' || pg_temp.i('source'), jsonb_build_object('x-correlation-id', gen_random_uuid()), v_payload::text, v_payload)#>>'{body,found}';
    WHEN 'workflow response' THEN
      RETURN to_jsonb(workflow_handlers.render_http_response_v1(v_step, v_run))#>>'{context_patch,http_response,body,found}';
    WHEN 'context step' THEN
      RETURN to_jsonb(workflow_handlers.context_extract_from_mapping_v1(v_step, v_run))#>>'{context_patch,found}';
    WHEN 'address step' THEN
      -- Without a match the step says so; with one it goes on to the address.
      RETURN CASE WHEN to_jsonb(workflow_handlers.execute_address_intake_v1(v_step, v_run))#>>'{operation_result,reason}' IN ('mapping_not_found', 'webhook_not_found', 'webhook_missing') THEN NULL ELSE p_mapping END;
  END CASE;
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM LIKE '%mapping_config % not found' THEN RETURN NULL; END IF;
  RAISE;
END;
$$;
SELECT is(pg_temp.answer(path, mapping), CASE mapping WHEN 'other' THEN NULL ELSE mapping END, path || ': mapping of ' || mapping)
  FROM unnest(ARRAY['webhook acknowledgement', 'workflow response', 'context step', 'address step']) WITH ORDINALITY p(path, n),
       unnest(ARRAY['own', 'shared', 'other']) WITH ORDINALITY m(mapping, o)
 ORDER BY n, o;

SELECT is(pg_temp.answer('address step', 'shared', inbox), expected, 'address step: ' || label)
  FROM (VALUES ('inbox_own', 'shared', 'webhook of its own organization'), ('inbox_other', NULL, 'webhook of another organization')) v(inbox, expected, label);

-- A run can be without an organization when an earlier release stored it. Then the scope of its template decides: a client
-- or a sender belongs to one organization, and its id is not the id of that organization.
CREATE FUNCTION pg_temp.scoped_answer(p_scope text, p_path text, p_mapping text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.workflow_templates SET scope_type = p_scope, scope_id = pg_temp.i(p_scope) WHERE id = pg_temp.i('template');
  RETURN pg_temp.answer(p_path, p_mapping, 'inbox_own', NULL);
END;
$$;
SELECT is(pg_temp.scoped_answer(scope, path, mapping), CASE mapping WHEN 'other' THEN NULL ELSE mapping END, 'template of a ' || scope || ', ' || path || ': mapping of ' || mapping)
  FROM unnest(ARRAY['client', 'sender']) scope, unnest(ARRAY['workflow response', 'context step', 'address step']) path, unnest(ARRAY['own', 'shared', 'other']) mapping
 ORDER BY scope, path, mapping;

SELECT * FROM finish();
ROLLBACK;

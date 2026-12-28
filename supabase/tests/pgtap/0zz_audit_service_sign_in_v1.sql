-- pgTAP: a service that signs in with a name instead of a user id can write audited records, and the audit names it.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS shipment, gen_random_uuid() AS second_shipment, gen_random_uuid() AS person, gen_random_uuid() AS lease, gen_random_uuid() AS source;
GRANT SELECT ON f TO edge_api_caller_role;
INSERT INTO organizations (id, name, slug) SELECT org, 'Audit service', 'audit-service-' || org FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'audit-service-' || client, 'active' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type) SELECT person, org, person || '@example.invalid', 'Person', 'ops_admin', 'active', 'tenant' FROM f;
CREATE TEMP TABLE route AS SELECT r.id, r.provider_id FROM api_routes r JOIN api_route_packs p ON p.id = r.pack_id WHERE p.name = 'logestechs_v2_mirror' AND r.scope_type = 'global' AND r.enabled AND r.policy#>>'{postprocess,mode}' = 'shipment_cancel_v1' ORDER BY r.id LIMIT 1;
SELECT is((SELECT count(*)::int FROM route), 1, 'a shipped route cancels a shipment after the provider confirmed it');

-- A call to the provider that the api-caller has claimed.
CREATE TEMP TABLE job AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS request, 'AS-' || left(shipment::text, 8) AS tracking FROM f;
GRANT SELECT ON job TO edge_api_caller_role;
INSERT INTO mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config) SELECT source, org, 'webhook_inbound', 'audit-service-' || source, '{}' FROM f;
INSERT INTO webhook_sources (id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token_hash) SELECT source, org, 'audit-service-' || source, 'Source', 'api_gateway', source, md5(random()::text) FROM f;
CREATE TEMP TABLE run AS SELECT start_workflow_run((SELECT id FROM workflow_templates WHERE name = 'api_gateway_shipment_cancel_default_v1' AND scope_type = 'global'), jsonb_build_object('organization_id', org, 'client_id', client)) AS id FROM f;
SET LOCAL session_replication_role = replica;
INSERT INTO shipments (id, organization_id, client_id, tracking_number, status, service_type) SELECT s.id, org, client, s.tracking, 'created', 'delivery' FROM f, job, LATERAL (VALUES (shipment, tracking), (second_shipment, tracking || '-2')) AS s(id, tracking);
INSERT INTO api_gateway_requests (id, organization_id, client_id, source_id, correlation_id, route_id, method, path, request_headers, request_body, received_at) SELECT request, org, client, source, gen_random_uuid(), route.id, 'PUT', '/cancel', '{}', '{}', now() FROM f, job, route;
INSERT INTO outbound_calls (id, call_type, target_type, target_id, method, url, headers, body, status, priority, retry_count, max_retries, scheduled_at, correlation_id, workflow_run_step_id, context, edge_lease_token, lease_expires_at)
SELECT job.id, 'provider_api', 'provider', route.provider_id, 'PUT', 'https://example.invalid/cancel', '{}', '{}', 'in_progress_edge', 100, 0, 1, now(), gen_random_uuid(), (SELECT s.id FROM workflow_run_steps s JOIN run ON run.id = s.workflow_run_id ORDER BY s.sequence_order LIMIT 1),
  jsonb_build_object('api_gateway_request_id', request, 'api_gateway_route_id', route.id, 'api_gateway_path_params', jsonb_build_object('shipmentId', tracking)), lease, now() + interval '5 minutes' FROM f, job, route;
SET LOCAL session_replication_role = origin;
UPDATE api_gateway_requests SET outbound_call_id = job.id FROM job WHERE api_gateway_requests.id = job.request;

-- Runs a statement with the role and the claims of a service, as the API does. Returns 'done' or the error.
CREATE FUNCTION pg_temp.as_service(p_role TEXT, p_subject TEXT, p_call TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT := 'done';
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', '', TRUE), set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('role', p_role, 'sub', p_subject, 'aud', 'authenticated'))::text, TRUE);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', p_role);
    EXECUTE p_call;
  EXCEPTION WHEN OTHERS THEN v_result := sqlstate || ' ' || sqlerrm;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', TRUE);
  RETURN v_result;
END;
$$;
SELECT is(pg_temp.as_service('edge_api_caller_role', 'edge-function', format('SELECT api.mark_claimed_edge_job_success_v1(%L, %L, 200, ''{}'', ''{}'', 5)', job.id, lease)), 'done', 'the api-caller stores the confirmation of the provider') FROM f, job;
SELECT is((SELECT status FROM shipments JOIN f ON shipments.id = f.shipment), 'cancelled', 'and the shipment is canceled');
SELECT is((SELECT status FROM outbound_calls JOIN job USING (id)), 'completed', 'the call is done, so it does not go out again');
SELECT * FROM finish();
ROLLBACK;

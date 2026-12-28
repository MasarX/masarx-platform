BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(8);

SELECT ok(
  NOT has_function_privilege('anon', 'api.driver_application_rate_limit_v1(text, text)', 'EXECUTE'),
  'anon cannot execute api.driver_application_rate_limit_v1'
);

SELECT ok(
  NOT has_function_privilege('authenticated', 'api.driver_application_rate_limit_v1(text, text)', 'EXECUTE'),
  'authenticated cannot execute api.driver_application_rate_limit_v1'
);

SELECT ok(
  has_function_privilege('service_role', 'api.driver_application_rate_limit_v1(text, text)', 'EXECUTE'),
  'service_role can execute api.driver_application_rate_limit_v1'
);

SELECT is(
  api.driver_application_rate_limit_v1('unknown_action', 'hash-a') #>> '{error,code}',
  'invalid_request',
  'rejects unknown action name'
);

SELECT is(
  api.driver_application_rate_limit_v1('driver_application_status', '') #>> '{error,code}',
  'invalid_request',
  'rejects empty ip hash'
);

SELECT is(
  api.driver_application_rate_limit_v1('driver_application_documents', 'sec-test-ip-a') ->> 'ok',
  'true',
  'allows first request under the per-address limit'
);

INSERT INTO public.public_tracking_access_events (action_name, ip_hash, outcome, created_at)
SELECT 'driver_application_documents', 'sec-test-ip-a', 'allowed', workflow_now()
FROM generate_series(1, 29);

SELECT is(
  api.driver_application_rate_limit_v1('driver_application_documents', 'sec-test-ip-a') #>> '{error,code}',
  'rate_limited',
  'blocks request once per-address limit is reached'
);

SELECT is(
  api.driver_application_rate_limit_v1('driver_application_documents', 'sec-test-ip-b') ->> 'ok',
  'true',
  'does not block an unrelated ip hash'
);

SELECT * FROM finish();
ROLLBACK;

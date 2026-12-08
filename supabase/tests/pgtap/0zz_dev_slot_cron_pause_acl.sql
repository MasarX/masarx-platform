BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(10);

-- The DEV slot schema as enroll.sql opens it, then the marker DDL the DEV migrate runner applies on
-- each pausing run (twice, as a second run re-applies it to an existing table).
CREATE SCHEMA masarx_dev_slot;
REVOKE ALL ON SCHEMA masarx_dev_slot FROM PUBLIC;
\ir ../../../config/ops/images/dev-runtime/cron-pause.sql
\ir ../../../config/ops/images/dev-runtime/cron-pause.sql

SELECT ok(NOT has_schema_privilege('anon', 'masarx_dev_slot', 'USAGE'), 'anon has no USAGE on the DEV slot schema');
SELECT ok(NOT has_schema_privilege('authenticated', 'masarx_dev_slot', 'USAGE'),
  'authenticated has no USAGE on the DEV slot schema');
SELECT ok(NOT has_table_privilege('anon', 'masarx_dev_slot.cron_pause',
  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'), 'anon holds no privilege on the cron pause marker');
SELECT ok(NOT has_table_privilege('authenticated', 'masarx_dev_slot.cron_pause',
  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'authenticated holds no privilege on the cron pause marker');
SELECT ok(NOT has_any_column_privilege('anon', 'masarx_dev_slot.cron_pause', 'SELECT, INSERT, UPDATE, REFERENCES'),
  'anon holds no column privilege on the cron pause marker');
SELECT ok(NOT has_any_column_privilege('authenticated', 'masarx_dev_slot.cron_pause', 'SELECT, INSERT, UPDATE, REFERENCES'),
  'authenticated holds no column privilege on the cron pause marker');
SELECT is((
  SELECT count(*) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.oid = 'masarx_dev_slot.cron_pause'::regclass AND a.grantee <> c.relowner
), 0::bigint, 'only the owner holds a privilege on the cron pause marker');

INSERT INTO masarx_dev_slot.cron_pause (paused_by, prior_auto_setting) VALUES (repeat('a', 40), NULL);

SET LOCAL ROLE anon;
SELECT throws_ok($$ SELECT paused_by FROM masarx_dev_slot.cron_pause $$, '42501', NULL,
  'anon cannot read the cron pause marker');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT paused_by FROM masarx_dev_slot.cron_pause $$, '42501', NULL,
  'authenticated cannot read the cron pause marker');
SELECT throws_ok($$ DELETE FROM masarx_dev_slot.cron_pause $$, '42501', NULL,
  'authenticated cannot clear the cron pause marker');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

-- Regression coverage for the canonical Mobile V2 proof writer's execution mode.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(2);

SELECT has_function(
  'public',
  'submit_fieldops_proof_v1',
  ARRAY['uuid', 'text', 'jsonb', 'uuid'],
  'canonical FieldOps proof writer exists with its four-argument signature'
);

SELECT is(
  (
    SELECT p.prosecdef
      FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)')
  ),
  TRUE,
  'canonical FieldOps proof writer remains SECURITY DEFINER after migration replay'
);

SELECT * FROM finish();
ROLLBACK;

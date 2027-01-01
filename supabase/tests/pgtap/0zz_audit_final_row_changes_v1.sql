-- Exercise both the migration's immediate repair and later contract refreshes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(37);

SELECT ok(NOT EXISTS (
  SELECT FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS roles(role_name)
  WHERE has_function_privilege(role_name, 'public.audit_trigger_inventory_v1()', 'EXECUTE')
), 'catalog inspection is internal to the scheduler and reconciler');

-- Check before invoking the reconciler. These installations started outside it.
SELECT is((
  SELECT count(*) FROM pg_trigger t
  WHERE t.tgrelid IN ('public.driver_application_document_attempts'::regclass,
    'public.route_load_manifest_actions'::regclass, 'public.tenant_user_invite_requests'::regclass,
    'public.platform_releases'::regclass, 'public.token_rotation_requests'::regclass)
    AND t.tgfoid = 'public.audit_capture_row_change()'::regprocedure
    AND t.tgenabled IN ('O', 'A') AND NOT t.tgisinternal
    AND ((t.tgname = 'audit_row_change' AND t.tgtype = 29)
      OR (t.tgname = 'audit_truncate_change' AND t.tgtype = 32))
), 10::bigint, 'all five direct installations have both AFTER triggers on upgrade');

CREATE TABLE public.pgtap_final_row (
  organization_id uuid DEFAULT '10000000-0000-0000-0000-000000000001',
  id integer,
  correlation_id uuid DEFAULT '20000000-0000-0000-0000-000000000002',
  note text,
  private_note text,
  updated_at timestamptz DEFAULT '2000-01-01T00:00:00Z',
  PRIMARY KEY (organization_id, id)
);
CREATE FUNCTION pg_temp.normalize_note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.note := upper(btrim(NEW.note));
  IF NEW.note = 'VETO' THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER z_normalize_note BEFORE INSERT OR UPDATE ON public.pgtap_final_row
  FOR EACH ROW EXECUTE FUNCTION pg_temp.normalize_note();
CREATE TRIGGER z_set_updated_at BEFORE UPDATE ON public.pgtap_final_row
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.pgtap_final_partitioned (id integer PRIMARY KEY, note text) PARTITION BY RANGE (id);
CREATE TABLE public.pgtap_final_mid PARTITION OF public.pgtap_final_partitioned
  FOR VALUES FROM (10) TO (40) PARTITION BY RANGE (id);
CREATE TABLE public.pgtap_final_always PARTITION OF public.pgtap_final_mid FOR VALUES FROM (10) TO (20);
CREATE TABLE public.pgtap_final_replica PARTITION OF public.pgtap_final_mid FOR VALUES FROM (20) TO (30);
CREATE TABLE public.pgtap_final_origin PARTITION OF public.pgtap_final_mid DEFAULT;
CREATE TABLE public.pgtap_final_leaf PARTITION OF public.pgtap_final_partitioned DEFAULT;
CREATE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.pgtap_final_partitioned
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
ALTER TABLE ONLY public.pgtap_final_mid ENABLE ALWAYS TRIGGER audit_row_change;
ALTER TABLE public.pgtap_final_always ENABLE ALWAYS TRIGGER audit_row_change;
ALTER TABLE public.pgtap_final_replica ENABLE REPLICA TRIGGER audit_row_change;
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.pgtap_final_partitioned
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();
CREATE VIEW public.pgtap_final_view AS SELECT id FROM public.pgtap_final_row;
CREATE TABLE public.audit_table_changes_pgtap_excluded (id int);

INSERT INTO public.table_contracts (table_name, audit_enabled) VALUES
  ('pgtap_final_row', true), ('pgtap_final_partitioned', true), ('pgtap_final_leaf', false),
  ('pgtap_final_view', true), ('pgtap_final_missing', true), ('audit_table_changes_pgtap_excluded', true);
INSERT INTO public.audit_redaction_rules (table_name, columns)
VALUES ('pgtap_final_row', ARRAY['private_note']);

CREATE TEMP TABLE first_repair AS SELECT * FROM public.ensure_audit_triggers();
SELECT results_eq(
  $$SELECT * FROM first_repair WHERE starts_with(table_name, 'pgtap_final_')
      OR table_name = 'audit_table_changes_pgtap_excluded' ORDER BY table_name$$,
  $$VALUES ('pgtap_final_partitioned'::text, true, false), ('pgtap_final_row', true, true)$$,
  'repair reports changed triggers and skips missing targets, views, ledger tables and children');
SELECT ok(EXISTS (
  SELECT FROM pg_trigger parent JOIN pg_trigger child ON child.tgparentid = parent.oid
  WHERE parent.tgrelid = 'public.pgtap_final_partitioned'::regclass
    AND child.tgrelid = 'public.pgtap_final_leaf'::regclass
    AND parent.tgname = 'audit_row_change' AND parent.tgtype = 29 AND child.tgtype = 29
), 'legacy parent and attached clone are repaired together');
INSERT INTO public.pgtap_final_partitioned (id) VALUES (1);
INSERT INTO public.pgtap_final_partitioned (id) VALUES (1) ON CONFLICT DO NOTHING;
SELECT results_eq(
  $$SELECT table_name, op, pk FROM public.audit_table_changes
    WHERE table_name IN ('pgtap_final_partitioned', 'pgtap_final_leaf')$$,
  $$VALUES ('pgtap_final_leaf'::text, 'INSERT'::text, '{"id":1}'::jsonb)$$,
  'the partition clone records exactly one physical insert and no rejected candidate');

CREATE TEMP VIEW partition_modes AS
  SELECT c.relname::text AS rel, t.tgenabled::text AS mode, t.tgtype::integer AS mask
  FROM pg_partition_tree('public.pgtap_final_partitioned') p
  JOIN pg_class c ON c.oid = p.relid
  JOIN pg_trigger t ON t.tgrelid = p.relid
  WHERE t.tgname = 'audit_row_change' AND t.tgfoid = 'public.audit_capture_row_change()'::regprocedure;
SELECT results_eq(
  $$SELECT * FROM partition_modes ORDER BY rel$$,
  $$VALUES ('pgtap_final_always', 'A', 29), ('pgtap_final_leaf', 'O', 29),
    ('pgtap_final_mid', 'A', 29), ('pgtap_final_origin', 'O', 29),
    ('pgtap_final_partitioned', 'O', 29), ('pgtap_final_replica', 'A', 29)$$,
  'repair retains replica coverage at every level and adds origin coverage to replica-only clones');

SET LOCAL session_replication_role = replica;
INSERT INTO public.pgtap_final_partitioned (id) VALUES (2), (11), (21), (31);
SET LOCAL session_replication_role = origin;
INSERT INTO public.pgtap_final_partitioned (id) VALUES (3), (12), (22), (32);
SELECT results_eq(
  $$SELECT table_name, op, (pk->>'id')::int FROM public.audit_table_changes
    WHERE table_name IN (SELECT rel FROM partition_modes) ORDER BY 3$$,
  $$VALUES ('pgtap_final_leaf', 'INSERT', 1), ('pgtap_final_leaf', 'INSERT', 3),
    ('pgtap_final_always', 'INSERT', 11), ('pgtap_final_always', 'INSERT', 12),
    ('pgtap_final_replica', 'INSERT', 21), ('pgtap_final_replica', 'INSERT', 22),
    ('pgtap_final_origin', 'INSERT', 32)$$,
  'only replica-covered leaves log replicated inserts and every leaf logs ordinary inserts exactly once');

-- An unchanged trigger must keep even its catalog tuple, not just its OID.
CREATE TEMP TABLE installed AS SELECT oid, ctid AS version FROM pg_trigger
WHERE (tgrelid = 'public.pgtap_final_row'::regclass OR tgrelid IN (
  SELECT relid FROM pg_partition_tree('public.pgtap_final_partitioned')
)) AND tgname IN ('audit_row_change', 'audit_truncate_change');
SELECT is((SELECT count(*) FROM public.ensure_audit_triggers()
  WHERE starts_with(table_name, 'pgtap_final_') AND (created_row_trigger OR created_truncate_trigger)),
  0::bigint, 'a second reconciliation reports no work');
SELECT is((SELECT count(*) FROM installed i JOIN pg_trigger t ON t.oid = i.oid AND t.ctid = i.version),
  9::bigint, 'healthy pairs and all mixed-mode clones are untouched');

ALTER TABLE public.pgtap_final_replica ENABLE REPLICA TRIGGER audit_row_change;
ALTER TABLE public.pgtap_final_leaf DISABLE TRIGGER audit_row_change;
SELECT results_eq(
  $$SELECT created_row_trigger, created_truncate_trigger FROM public.ensure_audit_triggers()
    WHERE table_name = 'pgtap_final_partitioned'$$,
  $$VALUES (true, false)$$, 'a healthy parent does not hide disabled or replica-only descendants');
SELECT results_eq(
  $$SELECT * FROM partition_modes WHERE rel IN ('pgtap_final_leaf', 'pgtap_final_replica') ORDER BY rel$$,
  $$VALUES ('pgtap_final_leaf', 'O', 29), ('pgtap_final_replica', 'A', 29)$$,
  'mode-only repair enables origin on both descendants without sacrificing replica coverage');
SELECT is((SELECT count(*) FROM installed i JOIN pg_trigger t ON t.oid = i.oid AND t.ctid = i.version),
  7::bigint, 'only the two drifted clones changed');

CREATE OR REPLACE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.pgtap_final_partitioned
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
ALTER TABLE ONLY public.pgtap_final_partitioned ENABLE ALWAYS TRIGGER audit_row_change;
ALTER TABLE public.pgtap_final_partitioned ENABLE REPLICA TRIGGER audit_truncate_change;
SELECT results_eq(
  $$SELECT created_row_trigger, created_truncate_trigger FROM public.ensure_audit_triggers()
    WHERE table_name = 'pgtap_final_partitioned'$$,
  $$VALUES (true, true)$$, 'repair also covers an ALWAYS parent and a replica-only statement trigger');
SELECT results_eq(
  $$SELECT rel, mode FROM partition_modes WHERE mode <> 'O'$$,
  $$VALUES ('pgtap_final_partitioned'::text, 'A'::text)$$,
  'restoring an ALWAYS parent does not recursively promote origin-only descendants');
SET LOCAL session_replication_role = replica;
TRUNCATE public.pgtap_final_partitioned;
SET LOCAL session_replication_role = origin;
TRUNCATE public.pgtap_final_partitioned;
SELECT is((SELECT count(*) FROM public.audit_table_changes
  WHERE table_name = 'pgtap_final_partitioned' AND op = 'TRUNCATE'), 2::bigint,
  'statement audit retains replica coverage and gains ordinary coverage');

SET LOCAL request.jwt.claims = '{"sub":"30000000-0000-0000-0000-000000000003"}';
CREATE TEMP VIEW captured AS SELECT * FROM public.audit_table_changes
  WHERE schema_name = 'public' AND table_name = 'pgtap_final_row';
INSERT INTO public.pgtap_final_row (id, note) VALUES (9, ' veto ');
SELECT is((SELECT count(*) FROM captured), 0::bigint, 'a later BEFORE trigger veto produces no audit event');
INSERT INTO public.pgtap_final_row (id, note, private_note) VALUES (1, ' first ', 'synthetic A');
SELECT is((SELECT count(*) FROM captured), 1::bigint, 'one audit row for a plain insert');
SELECT ok(EXISTS (
  SELECT FROM captured a CROSS JOIN public.pgtap_final_row f
  WHERE a.op = 'INSERT' AND a.row_old IS NULL
    AND a.row_new = to_jsonb(f) || '{"private_note":"[REDACTED]"}'::jsonb
    AND a.row_new->>'note' = 'FIRST'
    AND a.pk = jsonb_build_object('organization_id', f.organization_id, 'id', f.id)
    AND a.organization_id = f.organization_id AND a.correlation_id = f.correlation_id
    AND a.changed_by = '30000000-0000-0000-0000-000000000003'
), 'insert captures the normalized, redacted stored row with composite identity, actor and trace');

INSERT INTO public.pgtap_final_row (id, note, private_note) VALUES (1, ' ignored ', 'synthetic B')
  ON CONFLICT DO NOTHING;
SELECT is((SELECT count(*) FROM captured), 1::bigint, 'DO NOTHING writes no phantom INSERT');

INSERT INTO public.pgtap_final_row (id, note) VALUES (1, ' filtered ')
  ON CONFLICT (organization_id, id) DO UPDATE SET note = excluded.note WHERE false;
SELECT is((SELECT count(*) FROM captured), 1::bigint, 'a filtered conflict writes neither INSERT nor UPDATE');

INSERT INTO public.pgtap_final_row (id, note, private_note) VALUES (1, ' second ', 'synthetic C')
  ON CONFLICT (organization_id, id) DO UPDATE
  SET note = excluded.note, private_note = excluded.private_note, updated_at = '2001-01-01T00:00:00Z';
SELECT is((SELECT array_agg(op ORDER BY op) FROM captured), ARRAY['INSERT', 'UPDATE'],
  'a conflict adds only UPDATE');
SELECT ok(EXISTS (
  SELECT FROM captured a CROSS JOIN public.pgtap_final_row f
  WHERE a.op = 'UPDATE' AND a.row_old = (SELECT row_new FROM captured WHERE op = 'INSERT' AND row_new->>'note' = 'FIRST')
    AND a.row_new = to_jsonb(f) || '{"private_note":"[REDACTED]"}'::jsonb
    AND a.row_new->>'note' = 'SECOND' AND f.updated_at = now()
), 'conflict UPDATE links redacted snapshots and sees the final timestamp');

INSERT INTO public.pgtap_final_row (id, note) VALUES (2, ' third ')
  ON CONFLICT (organization_id, id) DO UPDATE SET note = excluded.note;
SELECT results_eq($$SELECT op, row_new->>'note' FROM captured WHERE pk->>'id' = '2'$$,
  $$VALUES ('INSERT'::text, 'THIRD'::text)$$, 'the non-conflicting upsert adds one normalized INSERT');

UPDATE public.pgtap_final_row SET note = ' fourth ', updated_at = '2002-01-01T00:00:00Z' WHERE id = 2;
SELECT results_eq(
  $$SELECT op, row_old->>'note', row_new->>'note', (row_new->>'updated_at')::timestamptz
    FROM captured WHERE pk->>'id' = '2' AND op = 'UPDATE'$$,
  $$VALUES ('UPDATE'::text, 'THIRD'::text, 'FOURTH'::text, now())$$,
  'ordinary UPDATE records the final normalized value and set_updated_at result');
DELETE FROM public.pgtap_final_row WHERE id = 1;
SELECT results_eq(
  $$SELECT pk->>'id', row_old->>'note', row_old->>'private_note', row_new FROM captured WHERE op = 'DELETE'$$,
  $$VALUES ('1'::text, 'SECOND'::text, '[REDACTED]'::text, NULL::jsonb)$$,
  'ordinary DELETE retains only the redacted OLD snapshot');
TRUNCATE public.pgtap_final_row;
SELECT results_eq(
  $$SELECT pk, row_old, row_new FROM captured WHERE op = 'TRUNCATE'$$,
  $$VALUES (NULL::jsonb, NULL::jsonb, NULL::jsonb)$$, 'TRUNCATE emits one statement record');
SELECT is((SELECT count(*) FROM captured), 6::bigint, 'no extra row or statement events');

-- Drift after initial installation must also be repaired on the next refresh.
CREATE OR REPLACE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.pgtap_final_row
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
ALTER TABLE public.pgtap_final_row ENABLE ALWAYS TRIGGER audit_row_change;
ALTER TABLE public.pgtap_final_row DISABLE TRIGGER audit_truncate_change;
SELECT results_eq(
  $$SELECT created_row_trigger, created_truncate_trigger FROM public.ensure_audit_triggers()
    WHERE table_name = 'pgtap_final_row'$$,
  $$VALUES (true, true)$$, 'later refresh repairs a reverted row trigger and disabled truncate trigger');
SELECT is((SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.pgtap_final_row'::regclass
  AND ((tgname = 'audit_row_change' AND tgtype = 29 AND tgenabled = 'A')
    OR (tgname = 'audit_truncate_change' AND tgtype = 32 AND tgenabled = 'O'))), 2::bigint,
  'repair preserves ALWAYS and enables statement auditing');

UPDATE public.table_contracts SET audit_enabled = false WHERE table_name = 'pgtap_final_row' AND table_schema = 'public';
SELECT results_eq(
  $$SELECT created_row_trigger, created_truncate_trigger FROM public.ensure_audit_triggers()
    WHERE table_name = 'pgtap_final_row'$$,
  $$VALUES (false, false)$$, 'disabling a contract reports no creations');
SELECT is((SELECT array_agg(tgname::text ORDER BY tgname) FROM pg_trigger
  WHERE tgrelid = 'public.pgtap_final_row'::regclass AND NOT tgisinternal),
  ARRAY['z_normalize_note', 'z_set_updated_at'], 'disabled contracts lose only the audit pair');

-- A name alone does not establish ownership, including on partitions where
-- CREATE OR REPLACE would otherwise silently overwrite a local trigger.
CREATE TRIGGER audit_row_change BEFORE INSERT ON public.pgtap_final_row
  FOR EACH ROW EXECUTE FUNCTION pg_temp.normalize_note();
SELECT lives_ok($$SELECT * FROM public.ensure_audit_triggers()$$,
  'a disabled contract leaves an unrelated same-name trigger alone');
UPDATE public.table_contracts SET audit_enabled = true WHERE table_name = 'pgtap_final_row' AND table_schema = 'public';
SELECT throws_ok($$SELECT * FROM public.ensure_audit_triggers()$$, 'P0001',
  'Cannot safely reconcile audit_row_change on public.pgtap_final_row',
  'an enabled contract refuses to replace an unrelated trigger');
SELECT ok(EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'public.pgtap_final_row'::regclass
  AND tgname = 'audit_row_change' AND tgfoid = 'pg_temp.normalize_note()'::regprocedure),
  'the unrelated same-name function binding survives');
UPDATE public.table_contracts SET audit_enabled = false WHERE table_name = 'pgtap_final_row' AND table_schema = 'public';
UPDATE public.table_contracts SET audit_enabled = false WHERE table_name = 'pgtap_final_partitioned' AND table_schema = 'public';
SELECT is((SELECT count(*) FROM public.ensure_audit_triggers()
  WHERE table_name = 'pgtap_final_partitioned' AND NOT created_row_trigger AND NOT created_truncate_trigger),
  1::bigint, 'disabling a partitioned contract reports no creations');
SELECT is((SELECT count(*) FROM pg_trigger WHERE tgrelid IN (
  SELECT relid FROM pg_partition_tree('public.pgtap_final_partitioned')
) AND tgname IN ('audit_row_change', 'audit_truncate_change')), 0::bigint,
  'disabling the parent removes the audit pair and all clones');
UPDATE public.table_contracts SET audit_enabled = true WHERE table_name = 'pgtap_final_partitioned' AND table_schema = 'public';
CREATE TRIGGER audit_row_change BEFORE UPDATE ON public.pgtap_final_leaf
  FOR EACH ROW EXECUTE FUNCTION pg_temp.normalize_note();
SELECT throws_ok($$SELECT * FROM public.ensure_audit_triggers()$$, 'P0001',
  'Cannot safely reconcile audit_row_change on public.pgtap_final_partitioned',
  'a local trigger on a partition cannot be replaced by an audit clone');

SELECT * FROM finish();
ROLLBACK;

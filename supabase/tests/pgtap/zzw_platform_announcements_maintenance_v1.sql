BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(11);
SELECT has_table('public', 'platform_announcements', 'announcement rows exist');
SELECT has_table('public', 'maintenance_windows', 'maintenance rows exist');
SELECT has_table('public', 'platform_announcement_acknowledgements', 'acknowledgement rows exist');
SELECT is((
  SELECT count(*) FROM pg_catalog.pg_trigger
  WHERE tgrelid IN ('public.platform_announcements'::regclass, 'public.maintenance_windows'::regclass,
                    'public.platform_announcement_acknowledgements'::regclass)
    AND tgname = 'audit_row_change' AND tgfoid = 'public.audit_capture_row_change()'::regprocedure
    AND tgenabled IN ('O', 'A') AND tgtype = 29 -- row (1), insert (4), delete (8), update (16), no BEFORE bit
), 3::bigint, 'all three notice tables audit rows after insert, update and delete');
SELECT has_function('public', 'ui_active_announcements_v1', ARRAY['text'], 'active read contract exists');
SELECT has_function('public', 'ui_announcement_acknowledge_v1', ARRAY['uuid','text'], 'ack contract exists');
SELECT has_function('api', 'ui_active_announcements_v1', ARRAY['text'], 'API active read wrapper exists');
SELECT col_not_null('public', 'platform_announcements', 'title_en', 'English title is required');
SELECT col_not_null('public', 'platform_announcements', 'title_ar', 'Arabic title is required');
SELECT col_not_null('public', 'maintenance_windows', 'timezone', 'maintenance display zone is required');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.platform_announcements'::regclass), 'announcements enforce RLS');
SELECT * FROM finish();
ROLLBACK;

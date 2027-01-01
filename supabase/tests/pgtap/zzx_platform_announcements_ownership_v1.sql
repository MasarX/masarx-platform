-- Regression coverage for announcement upsert ownership and immutable scope boundaries.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE announcement_fixture (
  org_a UUID NOT NULL,
  org_b UUID NOT NULL,
  tenant_a UUID NOT NULL,
  tenant_b UUID NOT NULL,
  platform_user UUID NOT NULL,
  global_announcement UUID NOT NULL,
  tenant_announcement UUID NOT NULL,
  global_maintenance UUID NOT NULL,
  tenant_maintenance UUID NOT NULL
);
GRANT SELECT ON announcement_fixture TO authenticated;
INSERT INTO announcement_fixture VALUES (
  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
);

INSERT INTO public.organizations (id, name, slug)
SELECT org_a, 'Announcement tenant A', 'announcement-a-' || substring(org_a::text, 1, 8)
FROM announcement_fixture
UNION ALL
SELECT org_b, 'Announcement tenant B', 'announcement-b-' || substring(org_b::text, 1, 8)
FROM announcement_fixture;
INSERT INTO auth.users (id, email)
SELECT actor, actor || '@example.invalid'
FROM announcement_fixture, LATERAL unnest(ARRAY[tenant_a, tenant_b, platform_user]) actor;
INSERT INTO public.users (
  id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id
)
SELECT tenant_a, org_a, tenant_a || '@example.invalid', 'Announcement tenant A', 'ops_admin', 'active', 'tenant', NULL::uuid
FROM announcement_fixture
UNION ALL
SELECT tenant_b, org_b, tenant_b || '@example.invalid', 'Announcement tenant B', 'ops_admin', 'active', 'tenant', NULL::uuid
FROM announcement_fixture
UNION ALL
SELECT platform_user, org_a, platform_user || '@example.invalid', 'Announcement platform', 'super_admin', 'active', 'platform', NULL::uuid
FROM announcement_fixture;

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, TRUE);
END;
$$;

CREATE FUNCTION pg_temp.announcement_args(
  p_id UUID, p_org UUID, p_title TEXT, p_timezone TEXT, p_audience JSONB, p_auto_clear BOOLEAN
) RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'id', p_id,
    'organization_id', p_org,
    'title_en', p_title,
    'title_ar', 'إعلان ' || p_title,
    'body_en', 'Body ' || p_title,
    'body_ar', 'المحتوى ' || p_title,
    'severity', 'warning',
    'starts_at', '2026-12-30T00:00:00Z',
    'ends_at', '2026-12-31T00:00:00Z',
    'timezone', p_timezone,
    'audience', p_audience,
    'requires_ack', FALSE,
    'auto_clear', p_auto_clear
  );
$$;

CREATE FUNCTION pg_temp.maintenance_args(
  p_id UUID, p_org UUID, p_title TEXT, p_timezone TEXT, p_audience JSONB, p_auto_clear BOOLEAN
) RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'id', p_id,
    'organization_id', p_org,
    'title_en', p_title,
    'title_ar', 'صيانة ' || p_title,
    'body_en', 'Body ' || p_title,
    'body_ar', 'المحتوى ' || p_title,
    'starts_at', '2026-12-30T00:00:00Z',
    'ends_at', '2026-12-31T00:00:00Z',
    'timezone', p_timezone,
    'audience', p_audience,
    'requires_ack', FALSE,
    'auto_clear', p_auto_clear
  );
$$;

SELECT pg_temp.act(platform_user) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT is(
  (api.ui_platform_announcement_upsert_v1(
    pg_temp.announcement_args(global_announcement, NULL, 'global-original', 'UTC', '{"products":["console"]}', TRUE)
  )->>'organization_id'),
  NULL,
  'platform user can create a global announcement'
) FROM announcement_fixture;
SELECT is(
  (api.ui_platform_announcement_upsert_v1(
    pg_temp.announcement_args(tenant_announcement, org_a, 'tenant-original', 'UTC', '{"roles":["ops_admin"]}', TRUE)
  )->>'organization_id')::UUID,
  org_a,
  'platform user can create a tenant announcement'
) FROM announcement_fixture;
SELECT is(
  (api.ui_maintenance_window_upsert_v1(
    pg_temp.maintenance_args(global_maintenance, NULL, 'global-original', 'UTC', '{"products":["portal"]}', TRUE)
  )->>'organization_id'),
  NULL,
  'platform user can create a global maintenance window'
) FROM announcement_fixture;
SELECT is(
  (api.ui_maintenance_window_upsert_v1(
    pg_temp.maintenance_args(tenant_maintenance, org_a, 'tenant-original', 'UTC', '{"roles":["ops_admin"]}', TRUE)
  )->>'organization_id')::UUID,
  org_a,
  'platform user can create a tenant maintenance window'
) FROM announcement_fixture;
RESET ROLE;

SELECT pg_temp.act(tenant_b) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  format(
    'SELECT api.ui_platform_announcement_upsert_v1(%L::jsonb)',
    pg_temp.announcement_args(tenant_announcement, org_b, 'tenant-takeover', 'Asia/Riyadh', '{"products":["fieldops"]}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant B cannot update tenant A announcement by submitting its own organization'
) FROM announcement_fixture;
SELECT throws_ok(
  format(
    'SELECT api.ui_maintenance_window_upsert_v1(%L::jsonb)',
    pg_temp.maintenance_args(tenant_maintenance, org_b, 'tenant-takeover', 'Asia/Riyadh', '{"products":["fieldops"]}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant B cannot update tenant A maintenance window by submitting its own organization'
) FROM announcement_fixture;
SELECT throws_ok(
  format(
    'SELECT api.ui_platform_announcement_upsert_v1(%L::jsonb)',
    pg_temp.announcement_args(global_announcement, org_b, 'global-takeover', 'Asia/Riyadh', '{"products":["fieldops"]}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant B cannot update a global announcement'
) FROM announcement_fixture;
SELECT throws_ok(
  format(
    'SELECT api.ui_maintenance_window_upsert_v1(%L::jsonb)',
    pg_temp.maintenance_args(global_maintenance, org_b, 'global-takeover', 'Asia/Riyadh', '{"products":["fieldops"]}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant B cannot update a global maintenance window'
) FROM announcement_fixture;
RESET ROLE;

SELECT pg_temp.act(tenant_a) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(
  (api.ui_platform_announcement_upsert_v1(
    pg_temp.announcement_args(tenant_announcement, org_a, 'tenant-updated', 'Asia/Riyadh', '{"products":["portal"],"roles":["ops_admin"]}', FALSE)
  )->>'timezone') = 'Asia/Riyadh',
  'tenant A can update its own announcement with an IANA display zone'
) FROM announcement_fixture;
SELECT ok(
  (api.ui_maintenance_window_upsert_v1(
    pg_temp.maintenance_args(tenant_maintenance, org_a, 'tenant-updated', 'Asia/Riyadh', '{"products":["fieldops"],"roles":["ops_admin"]}', FALSE)
  )->>'timezone') = 'Asia/Riyadh',
  'tenant A can update its own maintenance window with an IANA display zone'
) FROM announcement_fixture;
SELECT throws_ok(
  format(
    'SELECT api.ui_platform_announcement_upsert_v1(%L::jsonb)',
    pg_temp.announcement_args(global_announcement, org_a, 'global-takeover', 'Asia/Riyadh', '{}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant A cannot update a global announcement even with its own organization id'
) FROM announcement_fixture;
SELECT throws_ok(
  format(
    'SELECT api.ui_maintenance_window_upsert_v1(%L::jsonb)',
    pg_temp.maintenance_args(global_maintenance, org_a, 'global-takeover', 'Asia/Riyadh', '{}', FALSE)
  ),
  '42501', 'announcement:write_forbidden',
  'tenant A cannot update a global maintenance window even with its own organization id'
) FROM announcement_fixture;
RESET ROLE;
SELECT ok(
  (SELECT starts_at = '2026-12-30T00:00:00Z'::timestamptz
      AND timezone = 'Asia/Riyadh'
      AND audience = '{"products":["portal"],"roles":["ops_admin"]}'::jsonb
      AND auto_clear = FALSE
     FROM public.platform_announcements a, announcement_fixture f
    WHERE a.id = f.tenant_announcement),
  'announcement update preserves UTC instant, audience selectors, and auto-clear'
);
SELECT ok(
  (SELECT starts_at = '2026-12-30T00:00:00Z'::timestamptz
      AND timezone = 'Asia/Riyadh'
      AND audience = '{"products":["fieldops"],"roles":["ops_admin"]}'::jsonb
      AND auto_clear = FALSE
     FROM public.maintenance_windows m, announcement_fixture f
    WHERE m.id = f.tenant_maintenance),
  'maintenance update preserves UTC instant, audience selectors, and auto-clear'
);

SELECT pg_temp.act(platform_user) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(
  (api.ui_platform_announcement_upsert_v1(
    pg_temp.announcement_args(global_announcement, NULL, 'global-updated', 'Asia/Riyadh', '{"products":["console","portal"]}', FALSE)
  )->>'organization_id') IS NULL,
  'platform user can update a global announcement'
) FROM announcement_fixture;
SELECT ok(
  (api.ui_maintenance_window_upsert_v1(
    pg_temp.maintenance_args(global_maintenance, NULL, 'global-updated', 'Asia/Riyadh', '{"products":["console","portal"]}', FALSE)
  )->>'organization_id') IS NULL,
  'platform user can update a global maintenance window'
) FROM announcement_fixture;
RESET ROLE;

-- Use the transaction timestamp so expiry and acknowledgement never depend on the calendar.
UPDATE public.platform_announcements a SET starts_at = now() - interval '1 hour',
  ends_at = now(), auto_clear = (a.organization_id IS NULL), requires_ack = TRUE
FROM announcement_fixture f WHERE a.id IN (f.global_announcement, f.tenant_announcement);
UPDATE public.maintenance_windows m SET starts_at = now() - interval '1 hour',
  ends_at = now() + interval '1 hour', requires_ack = TRUE,
  audience = CASE WHEN m.organization_id IS NULL THEN jsonb_build_object('user_ids', jsonb_build_array(f.tenant_a))
                  ELSE m.audience END
FROM announcement_fixture f WHERE m.id IN (f.global_maintenance, f.tenant_maintenance);

CREATE FUNCTION pg_temp.visible(p_product TEXT, p_id UUID) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT api.ui_active_announcements_v1(p_product) @> jsonb_build_array(jsonb_build_object('id', p_id));
$$;

SELECT pg_temp.act(tenant_b) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(NOT pg_temp.visible('portal', tenant_announcement) AND NOT pg_temp.visible('fieldops', tenant_maintenance),
  'tenant B cannot read either tenant A row') FROM announcement_fixture;
SELECT ok(NOT pg_temp.visible('console', global_maintenance), 'a user selector excludes other accounts') FROM announcement_fixture;
SELECT throws_ok(format('SELECT api.ui_announcement_acknowledge_v1(%L)', tenant_announcement),
  'P0002', 'announcement:not_found', 'a foreign tenant cannot acknowledge an announcement') FROM announcement_fixture;
SELECT throws_ok(format('SELECT api.ui_announcement_acknowledge_v1(%L, ''maintenance'')', global_maintenance),
  'P0002', 'announcement:not_found', 'a user outside the audience cannot acknowledge global maintenance') FROM announcement_fixture;
SELECT throws_ok(format('SELECT api.ui_maintenance_window_upsert_v1(%L::jsonb)',
  pg_temp.maintenance_args(NULL, org_b, 'invalid', 'UTC', '{"roles":"ops_admin"}', TRUE)),
  '22023', 'announcement:invalid_audience', 'invalid role selection fails closed') FROM announcement_fixture;
RESET ROLE;

SELECT pg_temp.act(platform_user) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(NOT pg_temp.visible('portal', tenant_announcement) AND NOT pg_temp.visible('fieldops', tenant_maintenance),
  'platform scope cannot bypass the audience role') FROM announcement_fixture;
RESET ROLE;

SELECT pg_temp.act(tenant_a) FROM announcement_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(NOT pg_temp.visible('console', global_announcement), 'auto-clear hides a notice at the end instant') FROM announcement_fixture;
SELECT throws_ok(format('SELECT api.ui_announcement_acknowledge_v1(%L)', global_announcement),
  'P0002', 'announcement:not_found', 'expired auto-cleared notices cannot be acknowledged') FROM announcement_fixture;
SELECT ok(pg_temp.visible('portal', tenant_announcement) AND NOT pg_temp.visible('console', tenant_announcement),
  'non-clearing notice remains on the selected product for its target role') FROM announcement_fixture;
SELECT ok(pg_temp.visible('fieldops', tenant_maintenance) AND pg_temp.visible('console', global_maintenance),
  'the intended account can read tenant and targeted global maintenance') FROM announcement_fixture;
SELECT is(api.ui_announcement_acknowledge_v1(tenant_announcement)->>'ok', 'true', 'acknowledge the visible notice') FROM announcement_fixture;
SELECT is(api.ui_announcement_acknowledge_v1(tenant_announcement)->>'ok', 'true', 'repeated acknowledgement succeeds') FROM announcement_fixture;
SELECT is(api.ui_announcement_acknowledge_v1(tenant_maintenance, 'maintenance')->>'ok', 'true', 'acknowledge maintenance') FROM announcement_fixture;
SELECT ok(NOT pg_temp.visible('portal', tenant_announcement) AND NOT pg_temp.visible('fieldops', tenant_maintenance),
  'acknowledged rows leave the active list') FROM announcement_fixture;
SELECT throws_ok('SELECT * FROM public.platform_announcements', '42501', NULL, 'no direct table access');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.platform_announcement_acknowledgements ack JOIN announcement_fixture f
  ON ack.user_id = f.tenant_a AND (ack.announcement_id = f.tenant_announcement OR ack.maintenance_window_id = f.tenant_maintenance)),
  2::bigint, 'exactly one receipt per row and account');

-- A global audience can span tenants. Each recipient should see both notices but no recipient list.
UPDATE public.platform_announcements a SET ends_at = now() + interval '1 hour',
  audience = jsonb_build_object('products', jsonb_build_array('console'), 'user_ids', jsonb_build_array(f.tenant_a, f.tenant_b))
FROM announcement_fixture f WHERE a.id = f.global_announcement;
UPDATE public.maintenance_windows m SET audience = a.audience
FROM announcement_fixture f JOIN public.platform_announcements a ON a.id = f.global_announcement
WHERE m.id = f.global_maintenance;

CREATE FUNCTION pg_temp.private_global_notices(p_other_user UUID) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT count(DISTINCT notice->>'kind') = 2 AND bool_and(
    (notice->'audience' IS NOT DISTINCT FROM '{"products":["console"]}'::jsonb)
    AND strpos(notice::text, p_other_user::text) = 0
  )
  FROM announcement_fixture f, jsonb_array_elements(api.ui_active_announcements_v1('console')) notice
  WHERE (notice->>'kind' = 'announcement' AND notice->>'id' = f.global_announcement::text)
     OR (notice->>'kind' = 'maintenance' AND notice->>'id' = f.global_maintenance::text);
$$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.act(tenant_a) FROM announcement_fixture;
SELECT ok(pg_temp.private_global_notices(tenant_b),
  'tenant A receives both global notices without the account ID of tenant B') FROM announcement_fixture;
SELECT pg_temp.act(tenant_b) FROM announcement_fixture;
SELECT ok(pg_temp.private_global_notices(tenant_a),
  'tenant B receives both global notices without the account ID of tenant A') FROM announcement_fixture;
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

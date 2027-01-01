const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261230102014_aud03_subscription_oauth_p0_fix_v1.sql'),
  'utf8',
);

describe('AUD-03 P0 repair migration', () => {
  test('maps every subscription-event operation to a non-null billing action', () => {
    expect(migration).toContain("WHEN 'saas_subscription_events' THEN CASE p_op");
    expect(migration).toContain("WHEN 'INSERT' THEN 'billing.subscription_event_created'");
    expect(migration).toContain("WHEN 'DELETE' THEN 'billing.subscription_event_deleted'");
    expect(migration).toContain("ELSE 'billing.subscription_event_changed' END");
    expect(migration).toContain("WHEN 'saas_subscription_events' THEN");
    expect(migration).toContain("v_resource := 'saas_subscription_event'");
    expect(migration).toContain("ARRAY['payload']::TEXT[]");
  });

  test('limits OAuth activation to an UPDATE from draft to ready', () => {
    expect(migration).toContain(
      "p_new->>'auth_type' ~* '^oauth' AND p_op = 'UPDATE' AND p_old->>'status' = 'draft' AND p_new->>'status' = 'ready'",
    );
    expect(migration).toContain(
      "WHEN p_op = 'UPDATE' AND p_old->>'status' = 'draft' AND p_new->>'status' = 'ready'",
    );
    expect(migration).toContain(
      "v_new->>'auth_type' ~* '^oauth' AND TG_OP = 'UPDATE'\n          AND v_old->>'status' = 'draft' AND v_new->>'status' = 'ready'",
    );
    expect(migration).not.toMatch(/p_op = 'INSERT'[^\n]*integrations\.(?:oauth_)?connection_activated/);
    expect(migration).not.toMatch(/TG_OP = 'INSERT'[^\n]*integrations\.(?:oauth_)?connection_activated/);
  });

  test('keeps rotation and revocation as auditable changed rows', () => {
    expect(migration).toContain("public.audit_aud03_change_v1(v_old, v_new, 'last_rotated_at')");
    expect(migration).toContain("public.audit_aud03_change_v1(v_old, v_new, 'revoked_at')");
    expect(migration).toContain("'integrations.oauth_connection_rotated'");
    expect(migration).toContain("'integrations.oauth_connection_revoked'");
    expect(migration).toContain('SET LOCAL search_path TO public, extensions, pg_temp');
  });
});

const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261230102004_aud03_structured_billing_api_oauth_audit_v1.sql'),
  'utf8',
);

describe('AUD-03 structured audit contracts', () => {
  test('uses the post-main migration slot and one shared trigger contract', () => {
    expect(migration).toContain("pg_advisory_xact_lock(hashtext('20261230102004_aud03_structured_billing_api_oauth_audit_v1'))");
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.audit_capture_aud03_v1()');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.audit_aud03_action_v1');
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION public.audit_capture_aud03_v1() TO ui_rpc_executor');
    expect(migration).toContain('SELECT * FROM public.ensure_audit_triggers()');
  });

  test('records every requested lifecycle action with an allowlist', () => {
    for (const action of [
      'billing.plan_published',
      'billing.entitlement_changed',
      'billing.subscription_changed',
      'billing.credit_changed',
      'billing.payment_changed',
      'developer.api_key_created',
      'developer.api_key_rotated',
      'developer.api_key_revoked',
      'integrations.oauth_connection_activated',
      'integrations.plugin_activated',
    ]) expect(migration).toContain(`'${action}'`);
    expect(migration).toContain("v_changes := v_changes || public.audit_aud03_change_v1");
    expect(migration).toContain("PERFORM public.audit_append_v1(v_org, v_action");
    expect(migration).toContain("v_new->>'auth_type' ~* '^oauth'");
    expect(migration).toContain("v_new->>'status' = 'ready'");
    for (const field of ['published_at', 'stopped_at', 'revoked_at', 'activated_at']) {
      expect(migration).toContain(
        `COALESCE(v_old->'${field}', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb`,
      );
      expect(migration).not.toMatch(new RegExp(`(?:p_old|v_old)->'${field}'\\s+IS\\s+NULL`));
    }
    expect(migration).toContain(
      "COALESCE(v_old->'enabled', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'enabled', 'null'::jsonb)",
    );
    expect(migration).not.toContain("v_old->'enabled' IS DISTINCT FROM");
  });

  test('never captures secret, contact or payment payloads in structured changes', () => {
    for (const field of ['billing_email', 'provider_reference', 'reference', 'review_note', 'key_prefix', 'oauth_metadata', 'activation_payload']) {
      expect(migration).toContain(`'${field}'`);
    }
    expect(migration).toMatch(/audit_aud03_change_v1\(v_old, v_new, v_label, TRUE\)/);
    expect(migration).toContain("columns, redaction_token");
    expect(migration).toContain("redaction_token = EXCLUDED.redaction_token");
    expect(migration).not.toMatch(/to_jsonb\((?:OLD|NEW)\)\s*[,)]/);
  });

  test('replaces raw audit snapshots for the sensitive tables', () => {
    expect(migration).toContain('audit_enabled, notes');
    expect(migration).toContain('DO UPDATE SET audit_enabled = FALSE');
    for (const table of ['saas_billing_profiles', 'saas_payment_methods', 'saas_payments', 'client_api_keys', 'integration_connections']) {
      expect(migration).toContain(`('${table}'`);
    }
    expect(migration).toContain('DROP TRIGGER IF EXISTS audit_event_capture');
  });
});

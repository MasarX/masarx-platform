const fs = require('fs');
const path = require('path');

const read = (file) => fs.readFileSync(path.join(process.cwd(), 'supabase', file), 'utf8');
const sql = read('migrations/20261230102204_aud_07_audit_retention_delivery_v1.sql');
const health = read('migrations/20261230102214_aud_07_delivery_health_v1.sql');
const definerAllowlist = read('tests/pgtap/045a_definer_execute_allowlist.sql');

test('AUD-07 migration is append-only, policy-driven, and bounded', () => {
  expect(sql.startsWith('BEGIN;')).toBe(true);
  expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
  expect(sql).toMatch(/CREATE TABLE public\.audit_retention_policies/);
  expect(sql).toMatch(/CREATE TABLE public\.audit_delivery_outbox/);
  expect(sql).toMatch(/CREATE TABLE public\.audit_delivery_attempts/);
  expect(sql).toMatch(/UNIQUE \(idempotency_key\)/);
  expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
  expect(sql).toMatch(/lease_token = gen_random_uuid\(\)/);
  expect(sql).toMatch(/lease_token = p_lease_token/);
  expect(sql).toMatch(/payload_retention_until TIMESTAMPTZ NOT NULL/);
  expect(sql).toMatch(/payload_redacted_at TIMESTAMPTZ/);
  expect(sql).toMatch(/SET payload = NULL, payload_redacted_at = v_now/);
  expect(sql).toMatch(/audit_delivery_on_legal_hold_v1/);
  expect(sql).toContain("o.status IN ('succeeded', 'dead')");
  expect(sql).toContain("o.status IN ('awaiting_signature', 'pending')");
  expect(sql).toMatch(/FOR UPDATE SKIP LOCKED[\s\S]*p\.payload_retention_until > clock_timestamp\(\)/);
  expect(sql).toMatch(/FOR UPDATE OF o;[\s\S]*v_retry_at := clock_timestamp\(\)[\s\S]*v_retry_at < v_expiry/);
  expect(sql).not.toMatch(/DROP TRIGGER IF EXISTS audit_delivery_enqueue/i);
  expect(sql).toMatch(/A delivery lease token is required/);
  expect(health).toMatch(/user_has_capability_v1\('audit_log\.read'\)/);
  expect(definerAllowlist).toContain("public.ui_audit_delivery_health_v1(uuid)");
  expect(sql).toMatch(/LEAST\(3600/);
  expect(sql).toMatch(/awaiting_signature/);
  expect(health).toMatch(/حالة تسليم سجل التدقيق/);
  expect(sql).not.toMatch(/INTERVAL\s+'90 days'/i);
});

test('AUD-07 P0 remediation fences trigger access, holds, and expiry races', () => {
  expect(sql).toMatch(
    /REVOKE ALL ON FUNCTION public\.audit_delivery_enqueue_trigger_v1\(\)\s+FROM PUBLIC, anon, authenticated, service_role/,
  );
  expect(sql).toMatch(/audit_trail_heads[\s\S]*FOR UPDATE/);
  expect(sql).toMatch(/v_starts_at := clock_timestamp\(\)/);
  expect(sql).toMatch(/audit_event_on_legal_hold_at_v1/);
  expect(sql).toMatch(/audit_delivery_on_legal_hold_at_v1/);
  expect(sql).toMatch(/p_as_of IS NULL OR EXISTS/);
  expect(sql).toMatch(/audit_event_on_legal_hold_at_v1\(e, v_now\)/);
  expect(sql).toMatch(/audit_delivery_on_legal_hold_at_v1\(o, v_now\)/);
  expect(sql).toMatch(/WHERE id = p_outbox_id FOR UPDATE;[\s\S]*payload_retention_until > clock_timestamp\(\)/);
  expect(sql).toMatch(/Outbox row is missing, expired, or already signed/);
});

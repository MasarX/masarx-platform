const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/20261230100014_aud_07_audit_retention_delivery_v1.sql'),
  'utf8',
);

describe('AUD-07 migration contract', () => {
  test('retention, holds, evidence, and delivery are one transactional deployment', () => {
    expect(migration).toContain('CREATE TABLE public.audit_legal_holds');
    expect(migration).toContain('CREATE TABLE public.audit_retention_policy_evidence');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.purge_audit_events_v1()');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.sign_audit_delivery_v1');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.record_audit_delivery_attempt_v1');
    expect(migration.match(/BEGIN;/g)).toHaveLength(1);
    expect(migration.match(/COMMIT;/g)).toHaveLength(1);
  });
});

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../..');
const migrationName = '20261230102003_track3_rate_limit_headers_v1.sql';
const migration = fs.readFileSync(path.join(root, 'supabase/migrations', migrationName), 'utf8');

describe('Track 3 rate-limit response contract', () => {
  test('uses an append-only migration timestamp ending in seconds 03', () => {
    expect(migrationName).toMatch(/^\d{12}03_[a-z0-9_]+\.sql$/);
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.consume_webhook_source_rate_limit_v1');
    expect(migration).toContain('COMMIT;');
  });

  test('returns the standard hourly rate-limit headers on rejection', () => {
    for (const header of ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'retry-after']) {
      expect(migration).toContain(`'${header}'`);
    }
    expect(migration).toContain("'body', jsonb_build_object('error', 'rate_limited')");
    expect(migration).toContain("'RateLimit-Reset', v_reset_seconds::TEXT");
    expect(migration).toContain("'retry-after', v_reset_seconds::TEXT");
    expect(migration).toContain("'RateLimit-Remaining', '0'");
    expect(migration).toContain("'content-type', 'application/problem+json'");
  });
});

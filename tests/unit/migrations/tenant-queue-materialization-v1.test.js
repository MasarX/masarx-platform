const fs = require('node:fs');
const path = require('node:path');

const migrationPath = path.join(
  process.cwd(),
  'supabase/migrations/20261230150008_ops04_tenant_queue_materialization_v1.sql',
);
const sql = fs.readFileSync(migrationPath, 'utf8').replace(/\r\n/g, '\n');

describe('OPS-04 tenant queue materialization migration', () => {
  test('uses an append-only, correctly stamped migration and materializes both queue columns', () => {
    expect(path.basename(migrationPath)).toMatch(/^\d+_.+\.sql$/);
    expect(path.basename(migrationPath).slice(0, -4)).toMatch(/08_ops04_tenant_queue_materialization_v1$/);
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS organization_id UUID');
    expect(sql).toContain('UPDATE public.outbound_calls oc\nSET organization_id = oc.organization_id\nFROM eligible');
    expect(sql).toContain('UPDATE public.webhook_inbox\nSET organization_id = organization_id\nWHERE organization_id IS NULL');
    expect(sql).not.toMatch(/ALTER COLUMN\s+organization_id\s+SET\s+NOT NULL/i);
    expect(sql).not.toMatch(/ADD\s+CONSTRAINT\s+.*FOREIGN KEY/i);
    expect(sql).not.toContain('REFERENCES public.organizations(id)');
  });

  test('derives tenant scope from authoritative relationships and rejects ambiguity', () => {
    expect(sql).toContain("WHEN 'organization' THEN");
    expect(sql).toContain('FROM public.providers p');
    expect(sql).toContain('FROM public.clients c');
    expect(sql).toContain('FROM public.recipients r');
    expect(sql).toContain('FROM public.shipments s');
    expect(sql).toContain('FROM public.webhook_sources ws');
    expect(sql).toContain('COUNT(DISTINCT candidate.organization_id)');
    expect(sql).toContain("USING ERRCODE = '23514'");
    expect(sql).toContain("USING ERRCODE = '23503'");
    expect(sql).toContain("USING ERRCODE = '22023'");
  });

  test('preserves unresolved historical rows while validating future writes', () => {
    expect(sql).toContain('WHERE oc.organization_id IS NULL');
    expect(sql).toContain('Legacy rows with deleted or unknown');
    expect(sql).toContain('resolvable organization targets were not backfilled');
    expect(sql).toContain('resolvable webhook sources were not backfilled');
  });

  test('installs write-maintenance triggers and tenant queue indexes', () => {
    expect(sql).toContain('BEFORE INSERT OR UPDATE OF target_type, target_id, shipment_id, context, organization_id');
    expect(sql).toContain('BEFORE INSERT OR UPDATE OF webhook_source_id, organization_id');
    expect(sql).toContain('CREATE TRIGGER a000_materialize_organization_id');
    expect(sql).toContain('outbound_calls_tenant_queue_idx');
    expect(sql).toContain('(organization_id, status, scheduled_at, priority DESC)');
    expect(sql).toContain('webhook_inbox_tenant_queue_idx');
    expect(sql).toContain('(organization_id, processing_status, created_at, id)');
  });

  test('keeps tenant materialization additive and limits trigger execution to service_role', () => {
    expect(sql).toContain(
      'REVOKE ALL ON FUNCTION public.materialize_outbound_call_organization_v1() FROM PUBLIC, anon, authenticated;',
    );
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.materialize_outbound_call_organization_v1() TO service_role;',
    );
    expect(sql).toContain(
      'REVOKE ALL ON FUNCTION public.materialize_webhook_inbox_organization_v1() FROM PUBLIC, anon, authenticated;',
    );
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.materialize_webhook_inbox_organization_v1() TO service_role;',
    );
  });
});

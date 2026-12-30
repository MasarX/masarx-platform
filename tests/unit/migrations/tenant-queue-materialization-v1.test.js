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
    expect(sql).toContain('UPDATE public.outbound_calls\nSET organization_id = organization_id');
    expect(sql).toContain('UPDATE public.webhook_inbox\nSET organization_id = organization_id');
    expect(sql).toContain('ALTER COLUMN organization_id SET NOT NULL');
  });

  test('derives tenant scope from authoritative relationships and rejects ambiguity', () => {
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

  test('installs write-maintenance triggers and tenant queue indexes', () => {
    expect(sql).toContain('BEFORE INSERT OR UPDATE OF target_type, target_id, shipment_id, context, organization_id');
    expect(sql).toContain('BEFORE INSERT OR UPDATE OF webhook_source_id, organization_id');
    expect(sql).toContain('CREATE TRIGGER a000_materialize_organization_id');
    expect(sql).toContain('outbound_calls_tenant_queue_idx');
    expect(sql).toContain('(organization_id, status, scheduled_at, priority DESC)');
    expect(sql).toContain('webhook_inbox_tenant_queue_idx');
    expect(sql).toContain('(organization_id, processing_status, created_at, id)');
  });

  test('adds foreign keys so unknown tenant IDs fail closed at the database boundary', () => {
    expect(sql).toContain("conname = 'outbound_calls_organization_fk'");
    expect(sql).toContain("conname = 'webhook_inbox_organization_fk'");
    expect(sql).toMatch(/outbound_calls[\s\S]*REFERENCES public\.organizations\(id\) ON DELETE CASCADE/);
    expect(sql).toMatch(/webhook_inbox[\s\S]*REFERENCES public\.organizations\(id\) ON DELETE CASCADE/);
  });
});

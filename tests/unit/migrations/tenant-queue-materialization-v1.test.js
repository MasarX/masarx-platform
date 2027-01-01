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
    expect(sql).toContain('UPDATE public.outbound_calls oc\n    SET organization_id = c.target_org');
    expect(sql).toContain('UPDATE public.webhook_inbox wi\n  SET organization_id = ws.organization_id');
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
    expect(sql).toContain('s.id = NEW.shipment_id AND s.organization_id = v_target_org');
    expect(sql).toContain('s.id = c.shipment_id AND s.organization_id = c.target_org');
    expect(sql).not.toMatch(/JOIN public\.shipments|INTO v_shipment_org/i);
    expect(sql).toContain('v_context_org <> v_target_org');
    expect(sql).toContain("USING ERRCODE = '23514'");
    expect(sql).toContain("USING ERRCODE = '23503'");
    expect(sql).toContain("USING ERRCODE = '22023'");
  });

  test('resolves provider ownership from a linked run before checking provider access', () => {
    expect(sql).toContain('public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id)');
    expect(sql).toContain("WHEN wr.metadata->>'legacy_auto_attach' = 'true' THEN ws.organization_id");
    expect(sql).toContain("wr.context #>> '{job_context,webhook_id}' IS DISTINCT FROM receipt");
    expect(sql).toContain('ws.id = wi.webhook_source_id');
    expect(sql).toContain('NOT public.outbound_provider_in_organization_v1(p.id, NULL)');
    expect(sql).toContain('public.outbound_provider_in_organization_v1(NEW.target_id, v_target_org)');
    expect(sql).toContain('public.outbound_provider_in_organization_v1(target_id, target_org)');
    expect(sql).toContain('CREATE TRIGGER trg_outbound_calls_tenant');
  });

  test('checks renderer ownership during upgrade and every subsequent write', () => {
    expect(sql).toContain('LEFT JOIN LATERAL public.outbound_queue_renderer_scope_v1(');
    expect(sql).toContain('WHERE renderer_consistent IS FALSE');
    expect(sql).toContain("wr.metadata->>'legacy_auto_attach' IS DISTINCT FROM 'true'");
    expect(sql).toContain('public.outbound_queue_renderer_organization_v1(NEW)');
    expect(sql).toContain('job.target_id = job.renderer_credential_ref');
    expect(sql).toContain("wr.entry_point = 'enqueue_outbound_call'");
    expect(sql).toContain('public.resolve_label_renderer_organization_id_v1(job.body)');
    expect(sql).toContain('public.marketplace_system_org_id_v1()');
  });

  test('preserves unresolved historical rows while validating future writes', () => {
    expect(sql).toContain('c.organization_id IS NULL AND c.target_org IS NOT NULL');
    expect(sql).toContain('AND c.consistent AND c.shipment_matches');
    expect(sql).toContain('NOT shipment_matches AND EXISTS');
    expect(sql).toContain('organization_id IS DISTINCT FROM target_org');
    expect(sql).toContain('wi.organization_id IS DISTINCT FROM ws.organization_id');
    expect(sql.match(/TG_OP = 'UPDATE' AND OLD.organization_id IS NULL/g)).toHaveLength(2);
    expect(sql).toContain('OLD.organization_id <> v_target_org');
    expect(sql).toContain('OLD.organization_id <> v_source_org');
    expect(sql.match(/RETURN NEW;/g)).toHaveLength(2);
  });

  test('installs write-maintenance triggers and tenant queue indexes', () => {
    expect(sql).toContain('BEFORE INSERT OR UPDATE\n  ON public.outbound_calls');
    expect(sql).toContain('BEFORE INSERT OR UPDATE\n  ON public.webhook_inbox');
    expect(sql).toContain('CREATE TRIGGER a000_materialize_organization_id');
    expect(sql).toContain('outbound_calls_tenant_queue_idx');
    expect(sql).toContain('(organization_id, status, scheduled_at, priority DESC)');
    expect(sql).toContain('webhook_inbox_tenant_queue_idx');
    expect(sql).toContain('(organization_id, processing_status, created_at, id)');
  });

  test('keeps tenant materialization additive and limits trigger execution to service_role', () => {
    for (const queue of ['outbound_call', 'webhook_inbox']) {
      const fn = `public.materialize_${queue}_organization_v1()`;
      expect(sql).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC, anon, authenticated;`);
      expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${fn} TO service_role;`);
    }
  });
});

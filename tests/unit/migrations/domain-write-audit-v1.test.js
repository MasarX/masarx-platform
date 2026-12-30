const fs = require('fs');
const path = require('path');

const migrationPath = 'supabase/migrations/20261230100004_domain_write_audit_v1.sql';
const pgtapPath = 'supabase/tests/pgtap/0zz_domain_write_audit_v1.sql';
const read = (file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

describe('AUD-04 domain write audit migration', () => {
  const sql = read(migrationPath);

  test('uses the existing append-only audit sink and correlation context', () => {
    expect(sql).toContain('public.audit_append_v1');
    expect(sql).toContain("'correlation_id', public.current_correlation_id()");
    expect(sql).toContain('public.audit_scrub_v1');
  });

  test('requires explicit tenant attribution for sensitive access events', () => {
    expect(sql).toContain('v_org UUID := p_organization_id;');
    expect(sql).toContain('Sensitive access audit requires explicit tenant scope');
    expect(sql).not.toContain('COALESCE(p_organization_id, public.current_user_org_id())');
  });

  test('covers every high-risk mutation family with a canonical trigger', () => {
    for (const trigger of [
      'shipments', 'shipment_actions', 'settlement_events', 'finance_events', 'tasks',
      'route_assignments', 'reassignment_requests', 'import_runs', 'artifact_links',
      'pod_submissions', 'route_stop_pod', 'label_downloads',
    ]) {
      expect(sql).toContain(`audit_domain_${trigger}`);
    }
    for (const action of [
      'shipment_status_overridden', 'shipment_pod_changed', 'cod_adjusted',
      'settlement_adjusted', 'task_reassigned', 'task_overridden', 'import_lifecycle_outcome',
      'security.sensitive_downloaded', 'security.sensitive_exported',
    ]) {
      expect(sql).toContain(action);
    }
  });

  test('does not persist sensitive file content, URLs or credentials', () => {
    expect(sql).toContain('never file contents or URLs');
    expect(sql).toContain('public.audit_scrub_v1(COALESCE(p_metadata');
    expect(sql).not.toMatch(/INSERT INTO public\.audit_events[\s\S]+storage_key/);
  });

  test('keeps the pgTAP fixture transactional and complete', () => {
    const fixture = read(pgtapPath);
    expect(fixture).toContain('SELECT plan(22)');
    expect(fixture.trim()).toMatch(/ROLLBACK;$/);
  });

  test('fails closed when the download edge cannot persist its audit event', () => {
    const edge = read('supabase/functions/ui-resource-download/index.ts');
    expect(edge).toContain('audit_sensitive_access_v1');
    expect(edge).toContain('"x-correlation-id": correlationId');
    expect(edge).toContain('p_organization_id: organizationId');
    expect(edge).toContain('Download audit is unavailable.');
    expect(edge).toContain('const auditFailure = await denyWithoutAudit');
  });

  test('audits paged account exports once at the first page', () => {
    expect(sql).toContain('public.tenant_export_page_v1');
    expect(sql).toContain("IF p_after IS NULL THEN");
    expect(sql).toContain("'security.sensitive_exported', 'tenant_dataset'");
  });
});

const fs = require('fs');
const path = require('path');

const migrationPath = 'supabase/migrations/20261230102104_domain_write_audit_v1.sql';
const pgtapPath = 'supabase/tests/pgtap/0zz_domain_write_audit_v1.sql';
const read = (file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

describe('AUD-04 domain write audit migration', () => {
  const sql = read(migrationPath);

  test('uses the existing append-only audit sink and correlation context', () => {
    expect(sql).toContain('public.audit_append_v1');
    expect(sql).toContain("'correlation_id', public.current_correlation_id()");
    expect(sql).toContain('public.audit_scrub_v1');
    expect(sql).toContain("NULLIF(p_metadata->>'actor_user_id', '')::uuid");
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
    expect(fixture).toContain('SELECT plan(60)');
    expect(fixture.trim()).toMatch(/ROLLBACK;$/);
  });

  test('keeps the sensitive audit sink behind the service-role canonical boundary', () => {
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)\n  TO service_role;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION api.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)\n  TO service_role;');
    expect(sql).not.toContain('GRANT EXECUTE ON FUNCTION public.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)\n  TO authenticated, service_role;');
    expect(sql).not.toContain('GRANT EXECUTE ON FUNCTION api.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)\n  TO authenticated, service_role;');
  });

  test('fails closed when the download edge cannot persist its audit event', () => {
    const edge = read('supabase/functions/ui-resource-download/index.ts');
    expect(edge).toContain('audit_sensitive_access_v1');
    expect(edge).toContain('"x-correlation-id": correlationId');
    expect(edge).toContain('p_organization_id: organizationId');
    expect(edge).toContain('Download audit is unavailable.');
    expect(edge).toContain('const auditFailure = await denyWithoutAudit');
  });

  test.each(['shipments', 'finance_events'])('passes the logical %s table to cloned partition triggers', (table) => {
    expect(sql).toContain(`ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('${table}')`);
  });

  test('passes every authorized export page to the private helper before returning it', () => {
    const body = sql.split('CREATE OR REPLACE FUNCTION public.tenant_export_page_v1(')[1]
      .split('$function$;')[0].replace(/\s+/g, ' ');
    expect(body).toContain("public.assert_own_tenant_v1('organizations.write')");
    expect(body.match(/public\.audit_tenant_export_page_v1\(/g)).toHaveLength(1);
    expect(body).not.toMatch(/public\.(log_decision|audit_sensitive_access_v1)\(/);
    expect(body).toContain([
      'FROM public.tenant_export_rows_v1(v_org, p_dataset, p_after, v_limit) r;',
      'PERFORM public.audit_tenant_export_page_v1(v_org, p_dataset, p_after IS NULL, v_limit, v_count);',
      'RETURN jsonb_build_object(',
    ].join(' '));
  });

  test('keeps decision summaries first-page only and audits all pages except empty continuations', () => {
    const helper = sql.split('CREATE FUNCTION public.audit_tenant_export_page_v1(')[1]
      .split('$function$;')[0].replace(/\s+/g, ' ');
    expect(helper).toContain('SECURITY INVOKER SET search_path TO pg_catalog, pg_temp');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.audit_tenant_export_page_v1(UUID, TEXT, BOOLEAN, INTEGER, INTEGER, JSONB)\n  FROM PUBLIC, anon, authenticated, service_role;');
    expect(helper).toContain('IF NOT p_first_page AND p_row_count = 0 THEN RETURN; END IF;');
    expect(helper.match(/public\.log_decision\(/g)).toHaveLength(1);
    expect(helper.match(/public\.audit_sensitive_access_v1\(/g)).toHaveLength(1);
    expect(helper).toMatch(/IF p_first_page THEN .*public\.log_decision\(p_organization_id, 'tenant_export'.* END IF; PERFORM public\.audit_sensitive_access_v1\('security\.sensitive_exported', 'tenant_dataset', p_dataset,/);
    expect(helper).not.toMatch(/\|\| p_extra\b|\bp_extra \|\|/);
  });
});

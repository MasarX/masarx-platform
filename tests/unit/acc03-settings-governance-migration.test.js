const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(
  path.resolve(__dirname, '../../supabase/migrations/20261230111706_acc03_settings_governance_v1.sql'),
  'utf8',
);

test('hierarchy versions reuse the organization validation and redaction contracts', () => {
  expect(sql).toMatch(
    /BEFORE INSERT OR UPDATE OF category, value ON public.effective_settings_versions[^;]+EXECUTE FUNCTION public.validate_organization_setting_v1\(\)/,
  );
  expect(sql).toContain('res.settings_version_id, public.settings_preview_redact_v1(res.value)');
  expect(sql).toContain('IS DISTINCT FROM p_expected_version_id');
  for (const event of ['override', 'reset', 'governance_changed'])
    expect(sql).toContain(`'settings.${event}'`);
});

test('governance retains the scoped resolver and the service-only writer from ACC-03', () => {
  const resolver = sql.match(/FUNCTION public\.resolve_effective_settings_v1\([^]*?\$function\$;/)?.[0];
  expect(resolver).toContain("COALESCE(auth.role(), '') = 'service_role' AND auth.uid() IS NULL");
  expect(resolver).toContain(
    'IF NOT v_is_service AND public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE',
  );
  expect(resolver).toContain('s.is_locked OR s.is_pinned');
  expect(sql).not.toMatch(/\bcurrent_user\b|\bupsert_effective_setting_v1\b|\blast_updated\b/i);
  expect(sql.match(/v_org := public\.assert_effective_setting_change_v1\(/g)).toHaveLength(3);
  expect(sql).toContain('v_org IS DISTINCT FROM public.current_user_org_id()');
  expect(sql).toContain('v_rule.requires_approval IS NOT FALSE');
  expect(sql).not.toMatch(/GRANT [^;]+ TO [^;]*ui_rpc_executor/i);
});

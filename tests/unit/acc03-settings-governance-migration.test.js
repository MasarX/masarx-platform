const fs = require('fs');
const path = require('path');

test('ACC-03 governance migration is append-only and exposes lock/pin RPCs', () => {
  const migrationPath = path.resolve(
    __dirname,
    '../../supabase/migrations/20261230111706_acc03_settings_governance_v1.sql',
  );
  const migration = fs.readFileSync(migrationPath, 'utf8');
  expect(path.basename(migrationPath)).toMatch(/^20261230111706_/);
  expect(migration).toContain('ADD COLUMN IF NOT EXISTS is_pinned');
  expect(migration).toContain('effective_setting_override_v1');
  expect(migration).toContain('effective_setting_reset_v1');
  expect(migration).toContain('effective_setting_governance_v1');
  expect(migration).toContain('organization_settings_hierarchy_read_v1');
  expect(migration).toContain("'settings.override'");
  expect(migration).toContain("'settings.reset'");
  expect(migration).toContain("'settings.governance_changed'");
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.effective_setting_override_v1');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.effective_setting_reset_v1');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.effective_setting_governance_v1');
});

test('governance retains the scoped resolver and the service-only writer from ACC-03', () => {
  const sql = fs.readFileSync(
    path.resolve(__dirname, '../../supabase/migrations/20261230111706_acc03_settings_governance_v1.sql'),
    'utf8',
  );
  const resolver = sql.match(/FUNCTION public\.resolve_effective_settings_v1\([^]*?\$function\$;/)?.[0];
  expect(resolver).toContain("COALESCE(auth.role(), '') = 'service_role' AND auth.uid() IS NULL");
  expect(resolver).toContain('IF NOT v_is_service AND public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE');
  expect(resolver).toContain('s.is_locked OR s.is_pinned');
  expect(sql).not.toMatch(/\bcurrent_user\b|\bupsert_effective_setting_v1\b|\blast_updated\b/i);
  expect(sql.match(/v_org := public\.assert_effective_setting_change_v1\(/g)).toHaveLength(3);
  expect(sql).toContain('v_org IS DISTINCT FROM public.current_user_org_id()');
  expect(sql).toContain('v_rule.requires_approval IS NOT FALSE');
  expect(sql).not.toMatch(/GRANT [^;]+ TO [^;]*ui_rpc_executor/i);
});

// #2264: the Portal landing migration must not revert a settings write that commits while it runs, must keep an
// operator's explicit landing map, and must leave the stored navigation as the prior release expects.
const fs = require('fs');
const path = require('path');
const { sqlRisk } = require('../../../scripts/deploy/check-pending-migrations.cjs');

const directory = path.resolve(__dirname, '../../../supabase/migrations');
const files = fs.readdirSync(directory).filter((name) => /^\d{14}_portal_role_landing_v1\.sql$/.test(name));
const file = files[0];
const sql = file ? fs.readFileSync(path.join(directory, file), 'utf8') : '';
const body = sql.replace(/--[^\n]*/g, '');

function indexOf(pattern) {
  const match = pattern.exec(body);
  if (!match) throw new Error(`missing ${pattern}`);
  return match.index;
}

describe('portal role landing migration', () => {
  test('is one migration whose actor and advisory lock name its own file', () => {
    expect(files).toHaveLength(1);
    const stem = file.replace(/\.sql$/, '');
    expect(body).toContain(`pg_advisory_xact_lock(hashtext('${stem}'))`);
    expect(body).toContain(`'migration:${file}'`);
  });

  test('locks and verifies the root settings pair before it reads the value it writes', () => {
    const read = indexOf(/FROM public\.settings s\s+JOIN public\.settings_versions sv[\s\S]*?FOR UPDATE OF s, sv;/);
    const verified = indexOf(/v_row\.cached_value IS DISTINCT FROM v_row\.value[\s\S]*?v_row\.effective_until IS NOT NULL[\s\S]*?v_row\.approved_at IS NULL THEN\s+RAISE EXCEPTION/);
    const landingCheck = indexOf(/IF v_row\.value \? 'landing' THEN\s+RETURN;/);
    const next = indexOf(/v_next := v_row\.value \|\| jsonb_build_object\('landing', v_landing\);/);
    const write = indexOf(/public\.upsert_settings_value_v1\(\s*'ui_dashboard_config', v_root, NULL, v_next,/);
    const pointerCheck = indexOf(/v_write\.settings_id IS DISTINCT FROM v_row\.settings_id[\s\S]*?s\.settings_version_id = v_write\.settings_version_id[\s\S]*?RAISE EXCEPTION/);
    expect(read).toBeLessThan(verified);
    expect(verified).toBeLessThan(landingCheck);
    expect(landingCheck).toBeLessThan(next);
    expect(next).toBeLessThan(write);
    expect(write).toBeLessThan(pointerCheck);
    // The only settings write is the locked one; nothing reads the root value again without the lock.
    expect(body.match(/upsert_settings_value_v1\(/g)).toHaveLength(1);
    expect(body.match(/FROM public\.settings s\b/g)).toHaveLength(2);
  });

  test('leaves the stored navigation unchanged, so the prior release keeps working on rollback', () => {
    expect(body).not.toMatch(/ui_navigation/);
    expect(body).not.toContain('/portal/overview');
  });

  test('passes destructive-SQL screening', () => {
    expect(sqlRisk(sql)).toBe('');
  });
});

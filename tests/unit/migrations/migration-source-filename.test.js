const fs = require('node:fs');
const path = require('node:path');

const migrations = path.join(__dirname, '../../../supabase/migrations');
// Start after the latest merged stamp when this check was introduced.
const lastMergedStamp = '20261204054842';

test('each new migration source names the file that writes it', () => {
  const mismatches = [];
  for (const file of fs.readdirSync(migrations).sort()) {
    if (!/^\d+_.+\.sql$/.test(file) || file.split('_', 1)[0] <= lastMergedStamp) continue;

    const sql = fs.readFileSync(path.join(migrations, file), 'utf8');
    for (const match of sql.matchAll(/['"]migration:([^\s'"]+)['"]/g)) {
      const [, source] = match;
      if (source !== file) {
        const line = sql.slice(0, match.index).split('\n').length;
        mismatches.push({ file, line, source });
      }
    }
  }
  expect(mismatches).toEqual([]);
});

test('the restamped cross-tenant export worker keeps its source marker current', () => {
  const file = '20261230100012_platform_cross_tenant_export_worker_v1.sql';
  const sql = fs.readFileSync(path.join(migrations, file), 'utf8');

  expect(sql).toContain(`'migration:${file}'`);
});

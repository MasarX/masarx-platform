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
    for (const [, source] of sql.matchAll(/['"]migration:([^\s'"]+)['"]/g)) {
      if (source !== file) mismatches.push({ file, source });
    }
  }
  expect(mismatches).toEqual([]);
});

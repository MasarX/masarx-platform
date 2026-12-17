// #1288: every RBAC role template the migrations seed has its name in both shared catalogs
// (ui.resourceDetail.values.role_template), with the English equal to the seeded `name`. A template added by a later
// migration without catalog entries fails here, instead of showing English text on Arabic screens.
const fs = require('node:fs');
const path = require('node:path');
const { splitStatements } = require('../../utils/migration-sql');

const repoRoot = path.resolve(__dirname, '../../..');
const migrationsDir = path.join(repoRoot, 'supabase/migrations');
const ARABIC_SCRIPT = /[؀-ۿ]/;

// A template row opens with its (key, name) pair, in a VALUES list or as a single parenthesised row. The lookbehind
// skips function calls such as jsonb_build_object('seed', ...).
const TEMPLATE_ROW = /(?<![\w)])\(\s*'([a-z][a-z0-9_]*)'\s*,\s*'([^']+)'/g;

function readSeededTemplates() {
  const seeds = new Map();
  const unparsed = [];
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    for (const statement of splitStatements(sql)) {
      if (!/INSERT\s+INTO\s+public\.rbac_role_templates\s*\(/i.test(statement)) continue;
      const rows = [...statement.matchAll(TEMPLATE_ROW)];
      if (rows.length === 0) unparsed.push(file);
      // Files are read in migration order, so a later seed of the same key wins.
      for (const [, key, name] of rows) seeds.set(key, { name, file });
    }
  }
  return { seeds, unparsed };
}

function readTemplateCatalog(locale) {
  const messages = JSON.parse(fs.readFileSync(path.join(repoRoot, `packages/config/messages/${locale}.json`), 'utf8'));
  return messages.ui?.resourceDetail?.values?.role_template ?? {};
}

describe('RBAC role template names in the shared catalogs (#1288)', () => {
  const { seeds, unparsed } = readSeededTemplates();
  const en = readTemplateCatalog('en');
  const ar = readTemplateCatalog('ar');

  it('reads every rbac_role_templates insert in the migrations', () => {
    expect(unparsed).toEqual([]);
    // The templates seeded on main when this guard was added; the list only grows.
    expect([...seeds.keys()]).toEqual(
      expect.arrayContaining([
        'ops_admin',
        'finance',
        'agreements_admin',
        'fleet_manager',
        'warehouse_operator',
        'driver',
        'tenant_integrations_approver',
        'fieldops_money_driver',
        'super_admin',
        'supervisor',
      ]),
    );
  });

  it('names every seeded template in English exactly as its seed does', () => {
    const mismatches = [...seeds]
      .filter(([key, { name }]) => en[key] !== name)
      .map(([key, { name, file }]) => `${key}: seed "${name}" (${file}), catalog "${en[key] ?? ''}"`);
    expect(mismatches).toEqual([]);
  });

  it('names every seeded template in Arabic', () => {
    const missing = [...seeds.keys()].filter(
      (key) => typeof ar[key] !== 'string' || !ar[key].trim() || !ARABIC_SCRIPT.test(ar[key]),
    );
    expect(missing).toEqual([]);
  });

  it('holds no template name without a seeded template', () => {
    const stale = [...new Set([...Object.keys(en), ...Object.keys(ar)])].filter((key) => !seeds.has(key));
    expect(stale).toEqual([]);
  });
});
